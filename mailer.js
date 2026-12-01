// Minimal SMTP client.
//
// We can't add nodemailer (no package installs available for this project), so
// this speaks just enough SMTP to send one transactional email over an
// authenticated, encrypted connection. Two transports:
//   port 465 -> implicit TLS (connect straight into TLS)
//   port 587 -> plain connect, then STARTTLS upgrade
//
// Google Workspace accepts both with an App Password. It will NOT accept a
// normal account password.

const net = require('net');
const tls = require('tls');

const HOST = process.env.SMTP_HOST || 'smtp.gmail.com';
const PORT = parseInt(process.env.SMTP_PORT, 10) || 465;
const USER = process.env.SMTP_USER;
const PASS = process.env.SMTP_PASS;
const FROM = process.env.MAIL_FROM || USER;
const FROM_NAME = process.env.MAIL_FROM_NAME || 'Crayonauts';
// Implicit TLS by default on 465, STARTTLS elsewhere. SMTP_SECURE overrides,
// so a non-standard port can still be told which transport to use instead of
// silently falling back to plaintext.
const SECURE = process.env.SMTP_SECURE
  ? process.env.SMTP_SECURE === 'true'
  : PORT === 465;

const configured = Boolean(USER && PASS);

function readReply(socket, expect) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (chunk) => {
      buf += chunk.toString('utf8');
      // A reply is complete when a line reads "NNN <space>" (not "NNN-").
      const lines = buf.split(/\r?\n/).filter(Boolean);
      const last = lines[lines.length - 1] || '';
      if (!/^\d{3} /.test(last)) return;
      cleanup();
      const code = parseInt(last.slice(0, 3), 10);
      if (expect && !expect.includes(code)) {
        return reject(new Error('SMTP expected ' + expect.join('/') + ' but got: ' + last));
      }
      resolve({ code, text: buf });
    };
    const onErr = (e) => { cleanup(); reject(e); };
    const timer = setTimeout(() => { cleanup(); reject(new Error('SMTP timed out waiting for a reply')); }, 20000);
    function cleanup() {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('error', onErr);
    }
    socket.on('data', onData);
    socket.on('error', onErr);
  });
}

function say(socket, line, expect) {
  socket.write(line + '\r\n');
  return readReply(socket, expect);
}

function connect() {
  return new Promise((resolve, reject) => {
    const onFail = (e) => reject(e);
    if (SECURE) {
      const s = tls.connect({ host: HOST, port: PORT, servername: HOST }, () => resolve(s));
      s.once('error', onFail);
    } else {
      const s = net.connect({ host: HOST, port: PORT }, () => resolve(s));
      s.once('error', onFail);
    }
  });
}

// RFC 5321: a line consisting of a single "." ends the message, so any line
// that starts with "." must be escaped by doubling it.
function dotStuff(body) {
  return body.split(/\r?\n/).map(l => (l.startsWith('.') ? '.' + l : l)).join('\r\n');
}

// base64 for a mail body must be wrapped: RFC 2045 caps an encoded line at 76
// characters, and some servers reject or silently mangle anything longer.
function base64Lines(buffer) {
  return (buffer.toString('base64').match(/.{1,76}/g) || []).join('\r\n');
}

// `from` and `replyTo` are per-message because the three mailboxes on this
// domain do three different jobs: support@ is the customer's, admin@ sets
// creators up, accounts@ handles what they get paid. A creator whose welcome
// arrives from support@ replies to support@, and their question lands in the
// queue meant for parents whose book has not turned up.
function buildMessage({ to, subject, text, html, attachments, from, replyTo, headers: extra }) {
  // Extra headers, e.g. In-Reply-To so a reply lands in the customer's thread.
  // CR/LF stripped so nothing a customer wrote can smuggle in a header.
  const extraLines = (extra || []).map((h) => String(h).replace(/[\r\n]+/g, ' '));
  const alt = 'alt_' + Math.random().toString(36).slice(2);
  const sender = from || FROM;
  const answers = replyTo || sender;

  // The two readable versions of the same message.
  const altPart = [
    '--' + alt,
    'Content-Type: text/plain; charset=UTF-8',
    '',
    text,
    '--' + alt,
    'Content-Type: text/html; charset=UTF-8',
    '',
    html,
    '--' + alt + '--',
    ''
  ].join('\r\n');

  const files = attachments || [];
  if (!files.length) {
    const headers = [
      'From: ' + FROM_NAME + ' <' + sender + '>',
      'Reply-To: ' + answers,
      'To: ' + to,
      'Subject: ' + subject,
      'MIME-Version: 1.0',
      'Date: ' + new Date().toUTCString(),
      ...extraLines,
      'Content-Type: multipart/alternative; boundary="' + alt + '"'
    ].join('\r\n');
    return headers + '\r\n\r\n' + altPart;
  }

  // With a file attached the shape has to change: multipart/mixed on the
  // outside, the alternative pair as its first part, the files after it. Nested
  // the other way round, most clients show the PDF instead of the message.
  const mixed = 'mix_' + Math.random().toString(36).slice(2);
  const headers = [
    'From: ' + FROM_NAME + ' <' + sender + '>',
    'Reply-To: ' + answers,
    'To: ' + to,
    'Subject: ' + subject,
    'MIME-Version: 1.0',
    'Date: ' + new Date().toUTCString(),
    ...extraLines,
    'Content-Type: multipart/mixed; boundary="' + mixed + '"'
  ].join('\r\n');

  const parts = [
    '',
    '--' + mixed,
    'Content-Type: multipart/alternative; boundary="' + alt + '"',
    '',
    altPart
  ];
  for (const f of files) {
    parts.push(
      '--' + mixed,
      'Content-Type: ' + (f.contentType || 'application/octet-stream') + '; name="' + f.filename + '"',
      'Content-Transfer-Encoding: base64',
      'Content-Disposition: attachment; filename="' + f.filename + '"',
      '',
      base64Lines(f.content)
    );
  }
  parts.push('--' + mixed + '--', '');

  return headers + '\r\n' + parts.join('\r\n');
}

// envelopeTo: deliver to this address instead of `to`, while the To: header
// still names `to`. That is exactly what a Bcc copy looks like to the Bcc
// recipient - used for Trustpilot's invitation address, so the customer does
// not get a second email.
async function sendMail({ to, subject, text, html, attachments, from, replyTo, headers, envelopeTo }) {
  if (!configured) throw new Error('SMTP_USER / SMTP_PASS are not set.');
  // The envelope sender follows the header, or the two disagree and every
  // receiver that checks alignment - which is all of them now - marks it down.
  const sender = from || FROM;

  let socket = await connect();
  try {
    await readReply(socket, [220]);
    await say(socket, 'EHLO crayonauts', [250]);

    if (!SECURE) {
      await say(socket, 'STARTTLS', [220]);
      socket = await new Promise((resolve, reject) => {
        const up = tls.connect({ socket, servername: HOST }, () => resolve(up));
        up.once('error', reject);
      });
      await say(socket, 'EHLO crayonauts', [250]);
    }

    await say(socket, 'AUTH LOGIN', [334]);
    await say(socket, Buffer.from(USER).toString('base64'), [334]);
    await say(socket, Buffer.from(PASS).toString('base64'), [235]);

    await say(socket, 'MAIL FROM:<' + sender + '>', [250]);
    await say(socket, 'RCPT TO:<' + (envelopeTo || to) + '>', [250, 251]);
    await say(socket, 'DATA', [354]);

    socket.write(dotStuff(buildMessage({ to, subject, text, html, attachments, from: sender, replyTo, headers })) + '\r\n.\r\n');
    await readReply(socket, [250]);

    try { await say(socket, 'QUIT', [221]); } catch (e) { /* some servers just hang up */ }
    return true;
  } finally {
    try { socket.end(); socket.destroy(); } catch (e) {}
  }
}

// The email a customer gets once their payment clears.
// paid: only a book someone paid for gets the review link. Trustpilot does not
// allow review requests tied to a free product, so free-code books never see it.
const TRUSTPILOT_REVIEW_URL = 'https://www.trustpilot.com/evaluate/crayonauts.com';
// A printed-copy order gets the PDF straight away and the book by mail later.
// Without this line the ready email reads as if the PDF is all they bought -
// order 582's customer wrote in asking where her book was.
const PRINTED_COPY_DETAIL = 'It is being printed now and will be mailed to you. We will email you the tracking link as soon as it ships. '
  + 'The PDF is your digital copy, so you can start coloring while you wait.';
const PRINTED_COPY_LINE = 'Your printed book is on its way too. ' + PRINTED_COPY_DETAIL;

function orderReadyEmail({ childName, orderId, accessToken, siteUrl, pageCount, paid, printed }) {
  // The token rides in the URL FRAGMENT, not the query string: fragments are
  // not sent to servers and don't end up in access logs or Referer headers.
  const link = siteUrl + '?order=' + orderId + '#t=' + encodeURIComponent(accessToken);
  const who = childName || 'your child';
  const subject = 'Your coloring book is ready';
  const text = [
    'Thanks for your order!',
    '',
    who + "'s coloring book (" + pageCount + ' pages) is ready to download:',
    link,
    '',
    'Keep this link - it is how you get back to your book. It works for 30 days,',
    'so download the PDF and save it somewhere safe.',
    '',
    ...(printed ? [PRINTED_COPY_LINE, ''] : []),
    ...(paid ? ['Tell other parents what you think: ' + TRUSTPILOT_REVIEW_URL, ''] : []),
    '- Crayonauts'
  ].join('\n');
  const html = [
    '<div style="font-family:Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;color:#2A2724;">',
    '<h2 style="color:#2F5FA8;">Your coloring book is ready</h2>',
    '<p>Thanks for your order! ' + who + "'s coloring book (" + pageCount + ' pages) is ready.</p>',
    '<p><a href="' + link + '" style="display:inline-block;background:#2F5FA8;color:#fff;padding:12px 22px;border-radius:8px;text-decoration:none;font-weight:bold;">Download your book</a></p>',
    '<p style="font-size:13px;color:#6B6357;">Keep this email - that link is how you get back to your book. '
    + 'It works for <strong>30 days</strong>, so download the PDF and save it somewhere safe.</p>',
    printed ? '<p style="font-size:15px;background:#FFF6E0;border-radius:8px;padding:12px 14px;"><strong>Your printed book is on its way too.</strong> '
      + escapeHtml(PRINTED_COPY_DETAIL) + '</p>' : '',
    paid ? '<p style="font-size:14px;">Tell other parents what you think &mdash; <a href="' + TRUSTPILOT_REVIEW_URL + '">review us on Trustpilot</a>.</p>' : '',
    '</div>'
  ].join('');
  return { subject, text, html };
}

// Sent when the free preview would not draw and we finished it afterwards.
//
// The apology comes first and the pages come second, because by the time this
// lands the customer has already been told something went wrong and has had
// several minutes to decide we are not very good at this. The pages are the
// argument against that, so they are attached rather than linked - an inbox
// on a phone shows an image without asking, and a link is a decision.
//
// No discount, no offer, nothing to click except the way back to their own
// book. They asked for two free pages; this is the two free pages, late.
function previewReadyEmail({ childName, orderId, accessToken, siteUrl, pageCount, totalPages }) {
  // Same reasoning as the ready email: the token rides in the fragment, which
  // browsers do not send to servers and logs never see.
  const link = siteUrl + '?order=' + orderId + '#t=' + encodeURIComponent(accessToken);
  const who = childName || 'your child';
  const pages = pageCount === 1 ? 'page' : 'pages';
  const subject = 'Your free ' + pages + ' of ' + who + "'s coloring book";
  const text = [
    'Sorry about that - the drawing would not come out while you were waiting.',
    'It has now. Your free ' + pages + ' ' + (pageCount === 1 ? 'is' : 'are') + ' attached.',
    '',
    'To see ' + who + "'s whole book - all " + totalPages + ' pages - pick up where you left off:',
    link,
    '',
    'Nothing was charged and nothing was used up. If you would rather start',
    'again with a different photo, that is fine too.',
    '',
    '- Crayonauts'
  ].join('\n');
  const html = [
    '<div style="font-family:Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;color:#2A2724;">',
    '<h2 style="color:#2F5FA8;">Sorry about the wait</h2>',
    '<p>The drawing would not come out while you were on the site. It has now &mdash; '
    + 'your free ' + pages + ' ' + (pageCount === 1 ? 'is' : 'are') + ' attached to this email.</p>',
    '<p>To see ' + escapeHtml(who) + "'s whole book, all " + totalPages + ' pages:</p>',
    '<p><a href="' + link + '" style="display:inline-block;background:#2F5FA8;color:#fff;padding:12px 22px;'
    + 'border-radius:8px;text-decoration:none;font-weight:bold;">Pick up where you left off</a></p>',
    '<p style="font-size:13px;color:#6B6357;">Nothing was charged and nothing was used up. '
    + 'If you would rather start again with a different photo, that is fine too.</p>',
    '</div>'
  ].join('');
  return { subject, text, html };
}


// "Your book is waiting": up to two reminders to someone who typed their email
// at Unlock and then did not pay. The free pages ride along when we have them.
// Every one carries the stop link and the postal address - these are the only
// emails we send that the customer did not directly ask for.
function bookWaitingEmail({ childName, orderId, accessToken, siteUrl, stopUrl, stage, pageCount, totalPages, printLine }) {
  const link = siteUrl + '?order=' + orderId + '#t=' + encodeURIComponent(accessToken);
  const who = childName || 'your child';
  const whoHtml = escapeHtml(who);
  const pages = pageCount === 1 ? 'page is' : 'pages are';
  const second = stage === 2;
  const subject = second
    ? 'Still thinking about ' + who + "'s coloring book?"
    : who + "'s coloring book is waiting for you";
  const opener = second
    ? 'Just a last note: ' + who + "'s coloring book is still saved, ready whenever you are."
    : 'You started a coloring book for ' + who + ' on Crayonauts. It is saved, ready whenever you are.';
  const attachedLine = pageCount ? 'Your free ' + pages + ' attached so you can see them again.' : '';
  const address = 'Crayonauts, a service of Justice United Inc, 30 N Gould St, Ste R, Sheridan, WY 82801';
  const text = [
    opener,
    attachedLine,
    '',
    'Finish ' + who + "'s book - all " + totalPages + ' pages - here:',
    link,
    '',
    printLine || '',
    "Not happy with how it comes out? We'll redraw it once, free.",
    'Nothing has been charged.',
    '',
    '- Crayonauts',
    '',
    "Don't want these reminders? " + stopUrl,
    address
  ].filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n');
  const html = [
    '<div style="font-family:Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;color:#242636;">',
    '<h2 style="color:#242636;">' + (second ? 'Still thinking it over?' : whoHtml + '&rsquo;s book is waiting') + '</h2>',
    '<p>' + escapeHtml(opener) + (attachedLine ? ' ' + escapeHtml(attachedLine) : '') + '</p>',
    '<p><a href="' + link + '" style="display:inline-block;background:#E85D4A;color:#fff;padding:12px 22px;'
    + 'border-radius:8px;text-decoration:none;font-weight:bold;">Finish ' + whoHtml + '&rsquo;s book</a></p>',
    printLine ? '<p>' + escapeHtml(printLine) + '</p>' : '',
    '<p style="font-size:14px;">Not happy with how it comes out? We&rsquo;ll redraw it once, free. Nothing has been charged.</p>',
    '<p style="font-size:12px;color:#6B6357;margin-top:28px;">Don&rsquo;t want these reminders? '
    + '<a href="' + stopUrl + '" style="color:#6B6357;">Stop them here</a>.<br>' + escapeHtml(address) + '</p>',
    '</div>'
  ].join('');
  return { subject, text, html };
}

// The one email a new creator gets. Everything they need to start earning is
// in it, and nothing they have to fill in is: bank details and the W-9 are
// collected by the payment service, in a separate invite, because a routing
// number emailed back as an attachment sits in an inbox forever.
//
// The code is printed AND the link is printed. They are not the same thing to
// a creator: the link is what goes in a bio, the code is what goes in a
// caption somebody reads out loud. Give one and not the other and half the
// audience has no way through.
function creatorWelcomeEmail({ name, code, siteUrl, ratePercent, freeCode }) {
  const link = siteUrl + '?c=' + encodeURIComponent(code.toLowerCase());
  const first = String(name || '').trim().split(/\s+/)[0] || 'there';
  const rate = Number(ratePercent) || 25;
  const subject = "You're in - here's your Crayonauts code";
  const text = [
    'Hi ' + first + ',',
    '',
    "You're set up as a Crayonauts creator. Here is everything you need.",
    '',
    'Your code:  ' + code,
    'Your link:  ' + link,
    ''
  ];
  if (freeCode) {
    text.push(
      'And your free book, on us: choose Digital only, then use code ' + freeCode,
      'at checkout. It works once, it never expires, and it takes the price to zero.',
      '(The code covers the digital book, not the printed copy\'s shipping.)',
      ''
    );
  }
  text.push(
    'Either one works. The link is for your bio; the code is for when somebody',
    'is reading your caption or listening to you say it out loud. Both track',
    'back to you, and neither changes the price your audience pays.',
    '',
    'You earn ' + rate + '% of every book bought through them.',
    '',
    'The pay week runs Saturday 12:00am to Friday 11:59pm, US Eastern.',
    'Whatever sold in that week is paid out the Tuesday after it closes; most banks show it within 2 business days.',
    '',
    'One more thing: you will get a separate invite to set up how you get paid.',
    'That is where your tax form and your bank details go - please do not send',
    'either of those by email.',
    '',
    'Anything about setting up, just reply to this. Anything about what you are',
    'owed comes from accounts@crayonauts.com.',
    '',
    '- Crayonauts'
  );
  const textBody = text.join('\n');
  const html = [
    '<div style="font-family:Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;color:#2A2724;">',
    '<h2 style="color:#2F5FA8;">You&rsquo;re in, ' + escapeHtml(first) + '</h2>',
    '<p>You&rsquo;re set up as a Crayonauts creator. Here is everything you need.</p>',
    '<div style="background:#F6F4EF;border-radius:10px;padding:16px 18px;margin:18px 0;">',
    '<p style="margin:0 0 6px;font-size:13px;color:#6B6357;">Your code</p>',
    '<p style="margin:0 0 14px;font-size:22px;font-weight:bold;letter-spacing:1px;">' + escapeHtml(code) + '</p>',
    '<p style="margin:0 0 6px;font-size:13px;color:#6B6357;">Your link</p>',
    '<p style="margin:0;"><a href="' + link + '">' + escapeHtml(link) + '</a></p>',
    '</div>',
    freeCode
      ? '<div style="background:#FBF6EA;border-left:4px solid #E8622C;border-radius:8px;padding:14px 16px;margin:18px 0;">'
        + '<p style="margin:0 0 4px;font-weight:bold;">And your free book, on us.</p>'
        + '<p style="margin:0;">Choose <strong>Digital only</strong>, then use <strong style="letter-spacing:1px;">' + escapeHtml(freeCode)
        + '</strong> at checkout. It works once, it never expires, and it takes the price to zero.'
        + ' (The code covers the digital book, not the printed copy&rsquo;s shipping.)</p>'
        + '</div>'
      : '',
    '<p>Either one works. The link is for your bio; the code is for when somebody is reading your '
    + 'caption or listening to you say it out loud. Both track back to you, and neither changes the '
    + 'price your audience pays.</p>',
    '<p style="font-size:17px;"><strong>You earn ' + rate + '% of every book bought through them.</strong></p>',
    '<p>The pay week runs Saturday 12:00am to Friday 11:59pm, US Eastern. Whatever sold in that '
    + 'week is paid out the Tuesday after it closes; most banks show it within 2 business days.</p>',
    '<p style="font-size:13px;color:#6B6357;">One more thing: you&rsquo;ll get a separate invite to set '
    + 'up how you get paid. That&rsquo;s where your tax form and your bank details go &mdash; please '
    + 'don&rsquo;t send either of those by email.</p>',
    '<p style="font-size:13px;color:#6B6357;">Anything about setting up, just reply to this. '
    + 'Anything about what you&rsquo;re owed comes from accounts@crayonauts.com.</p>',
    '</div>'
  ].join('');
  return { subject, text: textBody, html };
}

// The separate invite the welcome email promises. The link opens a page
// Stripe hosts, so a creator's routing number and W-9 go to Stripe and never
// pass through this server or anybody's inbox. Whoever holds the link can
// start that page as them, which is why it says not to forward it.
function creatorPayoutSetupEmail({ name, setupUrl }) {
  const first = String(name || '').trim().split(/\s+/)[0] || 'there';
  const subject = 'Set up how you get paid by Crayonauts';
  const text = [
    'Hi ' + first + ',',
    '',
    'This is the invite to set up how you get paid. It is where your bank',
    'details and your tax form go.',
    '',
    'Set it up here:  ' + setupUrl,
    '',
    'The page is hosted by Stripe, who handle our payments. You type your',
    'details straight into Stripe - they are never emailed, and we never see',
    'your account number. It takes a few minutes.',
    '',
    'This link is yours alone. Please do not forward it: anybody who has it',
    'can start the setup as you.',
    '',
    'It works more than once. Stop partway and open it again later to pick up',
    'where you left off. Anything about setting up, just reply to this.',
    'Anything about what you are owed comes from accounts@crayonauts.com.',
    '',
    '- Crayonauts'
  ].join('\n');
  const html = [
    '<div style="font-family:Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;color:#2A2724;">',
    '<h2 style="color:#2F5FA8;">Set up how you get paid, ' + escapeHtml(first) + '</h2>',
    '<p>This is the invite to set up how you get paid. It&rsquo;s where your bank details and your '
    + 'tax form go.</p>',
    '<p style="margin:22px 0;"><a href="' + escapeHtml(setupUrl) + '" style="background:#2F5FA8;'
    + 'color:#fff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:bold;">'
    + 'Set up payouts</a></p>',
    '<p>The page is hosted by Stripe, who handle our payments. You type your details straight into '
    + 'Stripe &mdash; they&rsquo;re never emailed, and we never see your account number. It takes a '
    + 'few minutes.</p>',
    '<div style="background:#FBF6EA;border-left:4px solid #E8622C;border-radius:8px;padding:14px 16px;margin:18px 0;">'
    + '<p style="margin:0;"><strong>This link is yours alone.</strong> Please don&rsquo;t forward it: '
    + 'anybody who has it can start the setup as you.</p>'
    + '</div>',
    '<p style="font-size:13px;color:#6B6357;">It works more than once. Stop partway and open it again '
    + 'later to pick up where you left off. Anything about setting up, just reply to this. Anything '
    + 'about what you&rsquo;re owed comes from accounts@crayonauts.com.</p>',
    '</div>'
  ].join('');
  return { subject, text, html };
}

// Only ever wraps values that came off a form, so it covers the five that
// matter and does not pretend to be a sanitiser.
// The free-book giveaway: the code, and how to use it.
function giveawayCodeEmail({ name, code, siteUrl }) {
  // ?free=1 makes the order page offer the digital book only, so the code
  // really does take the total to $0 (it cannot cover printed-copy shipping).
  // &c= puts the code on the order itself, so nothing has to be typed. It also
  // matters when the visitor first came through a creator or ad link: then the
  // site attaches that link's code and Stripe shows no box to type one in.
  const bookUrl = String(siteUrl || '').replace(/\/+$/, '') + '/?free=1&c=' + encodeURIComponent(code);
  const first = String(name || '').trim().split(/\s+/)[0] || 'there';
  const subject = 'Your free Crayonauts book - code ' + code;
  const text = [
    'Hi ' + first + ',',
    '',
    'Here is your free coloring book code: ' + code,
    '',
    '1. Go to ' + bookUrl,
    '2. Upload a clear photo of your child facing the camera. You will see 2 pages free.',
    '3. Choose Digital only if asked and press Unlock. The link above already has your',
    '   code on it, so the price goes to $0. (Came to the site another way? Tap',
    '   "Have a code?" above Unlock, or type ' + code + ' at checkout.)',
    '',
    'The code works once. Your book arrives as a printable PDF you can print as many',
    'times as you like.',
    '',
    'All we ask in return: once your little one has colored a few pages, leave us an',
    'honest review. We will send you a quick reminder in a few days.',
    '',
    'Questions? Just reply to this email.',
    '',
    '- Crayonauts'
  ].join('\n');
  const html = [
    '<div style="font-family:Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;color:#2A2724;">',
    '<h2 style="color:#2F5FA8;">Your free book, ' + escapeHtml(first) + '</h2>',
    '<div style="background:#F6F4EF;border-radius:10px;padding:16px 18px;margin:18px 0;">',
    '<p style="margin:0 0 6px;font-size:13px;color:#6B6357;">Your code</p>',
    '<p style="margin:0;font-size:24px;font-weight:bold;letter-spacing:1px;">' + escapeHtml(code) + '</p>',
    '</div>',
    '<ol style="padding-left:20px;line-height:1.6;">',
    '<li>Go to <a href="' + bookUrl + '">' + escapeHtml(siteUrl.replace(/^https?:\/\//, '')) + '</a></li>',
    '<li>Upload a clear photo of your child facing the camera. You&rsquo;ll see 2 pages free.</li>',
    '<li>Choose <strong>Digital only</strong> if asked and press <strong>Unlock</strong>. The link above already has your code on it, so the price goes to $0. '
    + '(Came to the site another way? Tap <strong>Have a code?</strong> above Unlock, or type <strong>' + escapeHtml(code) + '</strong> at checkout.)</li>',
    '</ol>',
    '<p>The code works once. Your book arrives as a printable PDF you can print as many times as you like.</p>',
    '<p>All we ask in return: once your little one has colored a few pages, leave us an honest review. '
    + 'We&rsquo;ll send you a quick reminder in a few days.</p>',
    '<p style="font-size:13px;color:#6B6357;">Questions? Just reply to this email.</p>',
    '</div>'
  ].join('');
  return { subject, text, html };
}

// A few days after a giveaway claim: the review we asked for.
function reviewAskEmail({ name, reviewUrl }) {
  const first = String(name || '').trim().split(/\s+/)[0] || 'there';
  const subject = 'How did the coloring book go?';
  const text = [
    'Hi ' + first + ',',
    '',
    'Hope your little one is enjoying their Crayonauts book!',
    '',
    'If you have a minute, an honest review would help our small family business a lot:',
    reviewUrl,
    '',
    'A photo of them coloring would be amazing too - just reply to this email with it.',
    '',
    "Haven't made your book yet? Your code still works at crayonauts.com.",
    '',
    'Thank you!',
    '- Crayonauts'
  ].join('\n');
  const html = [
    '<div style="font-family:Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;color:#2A2724;">',
    '<p>Hi ' + escapeHtml(first) + ',</p>',
    '<p>Hope your little one is enjoying their Crayonauts book!</p>',
    '<p>If you have a minute, an honest review would help our small family business a lot:</p>',
    '<p><a href="' + reviewUrl + '" style="display:inline-block;background:#E8622C;color:#fff;padding:10px 18px;'
    + 'border-radius:999px;text-decoration:none;font-weight:bold;">Leave a review</a></p>',
    '<p>A photo of them coloring would be amazing too &mdash; just reply to this email with it.</p>',
    '<p style="font-size:13px;color:#6B6357;">Haven&rsquo;t made your book yet? Your code still works at crayonauts.com.</p>',
    '<p>Thank you!<br>Crayonauts</p>',
    '</div>'
  ].join('');
  return { subject, text, html };
}

// Plain text from the support assistant, with a matching HTML part.
// The printed copy has left Lulu. One email, with the tracking link.
// `names`: the books in one box when several were bought together - one email
// for the parcel, naming every book in it.
function printShippedEmail({ childName, trackingUrl, names }) {
  const list = (Array.isArray(names) ? names : []).map((n) => String(n || '').trim()).filter(Boolean);
  const several = list.length > 1;
  const joined = several ? list.slice(0, -1).join(', ') + ' and ' + list[list.length - 1] : '';
  const who = several ? '' : String(childName || '').trim();
  const book = several ? 'the printed coloring books for ' + joined
    : (who ? who + "'s printed coloring book" : 'your printed coloring book');
  const subject = several ? 'Your printed coloring books are on their way'
    : (who ? book : 'Your printed coloring book') + ' is on its way';
  const lines = [
    'Good news: ' + book + (several ? ' have shipped, together in one box.' : ' has shipped.'),
    ''
  ];
  if (trackingUrl) lines.push('Track it here:', trackingUrl, '');
  lines.push(trackingUrl ? 'It comes by regular mail, and the tracking link shows where it is.' : 'It comes by regular mail.', '',
    'Questions? Just reply to this email.', '', '- Crayonauts');
  const text = lines.join('\n');
  const html = [
    '<div style="font-family:Helvetica,Arial,sans-serif;max-width:520px;margin:0 auto;color:#2A2724;">',
    '<p>Good news: ' + escapeHtml(book) + (several ? ' have shipped, together in one box.' : ' has shipped.') + '</p>',
    trackingUrl ? '<p><a href="' + escapeHtml(trackingUrl) + '" style="display:inline-block;background:#E8622C;color:#fff;'
      + 'padding:10px 18px;border-radius:999px;text-decoration:none;font-weight:bold;">Track your book</a></p>' : '',
    '<p>' + (trackingUrl ? 'It comes by regular mail, and the tracking link shows where it is.' : 'It comes by regular mail.') + '</p>',
    '<p style="font-size:13px;color:#6B6357;">Questions? Just reply to this email.</p>',
    '<p>Crayonauts</p>',
    '</div>'
  ].join('');
  return { subject, text, html };
}

function plainEmail(text) {
  const html = '<div style="font-family:Helvetica,Arial,sans-serif;max-width:560px;color:#2A2724;'
    + 'white-space:pre-wrap;line-height:1.5;">' + escapeHtml(text) + '</div>';
  return { text, html };
}

function escapeHtml(v) {
  return String(v)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

module.exports = { sendMail, bookWaitingEmail, printShippedEmail, giveawayCodeEmail, reviewAskEmail, plainEmail, orderReadyEmail, previewReadyEmail, creatorWelcomeEmail, creatorPayoutSetupEmail, buildMessage, configured, HOST, PORT, SECURE, USER: USER || null };
