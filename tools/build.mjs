#!/usr/bin/env node
// Builds the public site into dist/ from templates/ and content/.
//
//   node tools/build.mjs
//
// The words and photos the band edits (directly or through Pages CMS) live in
// content/*.json and content/photos/. This script checks them, escapes every
// value so no text can inject markup, grades and resizes the photos with
// ImageMagick (stripping all metadata, including GPS location), and writes a
// static site. If anything required is missing it stops with a message and
// writes nothing, so the live site keeps its last good version.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from 'node:fs';
import { dirname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');
const CACHE = join(ROOT, '.cache', 'photos');

// The site's public address, without a trailing slash. Used for the canonical
// link, link previews, the sitemap and the structured data.
const SITE_URL = 'https://parallelwaveensemble.com';

// --- Content ---------------------------------------------------------------

const errors = [];
const fail = (msg) => errors.push(msg);

function load(name) {
  const file = join(ROOT, 'content', `${name}.json`);
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    fail(`content/${name}.json can't be read: ${error.message}`);
    return {};
  }
}

const content = { ...load('home'), privacy: load('privacy'), site: load('site') };

const get = (path) => path.split('.').reduce((v, k) => (v == null ? undefined : v[k]), content);
const text = (v) => (typeof v === 'string' ? v.trim() : '');

// Fields the page needs, with the most characters each may hold.
const REQUIRED = {
  'meta.title': 80, 'meta.description': 300,
  'hero.title': 50, 'hero.lede': 180, 'hero.bookLabel': 30, 'hero.aboutLabel': 30,
  'hero.photo': 0, 'hero.photoAlt': 300,
  'about.heading': 80, 'about.text': 2000, 'about.photo': 0, 'about.photoAlt': 300,
  'interlude.photo': 0,
  'booking.heading': 80, 'booking.intro': 400, 'booking.photo': 0, 'booking.photoAlt': 300,
  'newsletter.heading': 80, 'newsletter.intro': 300, 'newsletter.photo': 0, 'newsletter.photoAlt': 300,
  'privacy.intro': 600, 'privacy.updated': 40,
};
const OPTIONAL = {
  'meta.shareTitle': 100, 'meta.shareDescription': 300, 'about.photoCredit': 120,
  'booking.smallPrint': 300, 'excerpt.heading': 80, 'excerpt.note': 200,
  'musicians.heading': 80, 'events.heading': 80, 'events.upcomingEmpty': 200,
};
for (const [path, max] of Object.entries({ ...REQUIRED, ...OPTIONAL })) {
  const v = get(path);
  if (v != null && typeof v !== 'string') fail(`${path} must be text`);
  else if (path in REQUIRED && !text(v)) fail(`${path} is empty`);
  else if (max && text(v).length > max) fail(`${path} is ${text(v).length} characters; keep it to ${max}`);
}
// Link previews fall back to the page's own title and description.
if (content.meta) {
  content.meta.shareTitle = text(content.meta.shareTitle) || content.meta.title;
  content.meta.shareDescription = text(content.meta.shareDescription) || content.meta.description;
}

const sections = get('privacy.sections');
if (!Array.isArray(sections) || !sections.length) fail('privacy.sections needs at least one section');
else sections.forEach((s, i) => {
  if (!text(s?.heading)) fail(`privacy section ${i + 1} has no heading`);
  if (!text(s?.text)) fail(`privacy section ${i + 1} has no text`);
});

// Site settings: contact, links and the excerpt recording.
const site = content.site;
const contactEmail = text(site.contactEmail);
if (contactEmail && !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]+$/.test(contactEmail)) fail(`contactEmail "${contactEmail}" isn't an email address`);
const social = [];
for (const [i, link] of (Array.isArray(site.social) ? site.social : []).entries()) {
  const label = text(link?.label), url = text(link?.url);
  if (!label || !url) { fail(`social link ${i + 1} needs both a label and a web address`); continue; }
  if (!/^https?:\/\/[^\s<>"]+$/.test(url)) { fail(`social link "${label}" must start with https://`); continue; }
  social.push({ label, url });
}

// A path the CMS stored, checked to stay inside its own folder.
function mediaPath(value, folder, what) {
  const raw = text(value).replace(/^\/+/, '');
  const rel = normalize(raw);
  if (!raw || !rel.startsWith(`${folder}/`) || rel.includes('..')) { fail(`${what}: "${raw}" must be a file in ${folder}/`); return null; }
  if (!existsSync(join(ROOT, rel))) { fail(`${what}: ${rel} doesn't exist`); return null; }
  return rel;
}

// The Recording section: any number of recordings, each with its own player.
const excerpts = [];
if (site.excerpt?.enabled) {
  const given = Array.isArray(site.excerpt.recordings) ? site.excerpt.recordings : [];
  if (!given.length) fail('the recordings are turned on but none has been added');
  if (!text(get('excerpt.heading'))) fail('the recordings are turned on but excerpt.heading is empty');
  for (const [i, rec] of given.entries()) {
    const what = `recording ${i + 1}`;
    if (!text(rec?.title)) fail(`${what} has no title`);
    const src = mediaPath(rec?.audio, 'content/audio', what);
    if (src && text(rec?.title)) excerpts.push({ src, title: text(rec.title), credit: text(rec.credit) });
  }
}

// Musicians and events are lists the band fills in. Each section appears on
// the page only once it has at least one entry.
const list = (path) => (Array.isArray(get(path)) ? get(path) : []);

const musicians = [];
for (const [i, person] of list('musicians.people').entries()) {
  const name = text(person?.name), bio = text(person?.bio);
  const who = name || `musician ${i + 1}`;
  if (!name) { fail(`musician ${i + 1} has no name`); continue; }
  if (!bio) { fail(`${who} has no bio`); continue; }
  if (bio.length > 1200) fail(`${who}'s bio is ${bio.length} characters; keep it to 1200`);
  let photo = null;
  if (text(person.photo)) {
    photo = mediaPath(person.photo, 'content/photos', `${who}'s photo`);
    if (!text(person.photoAlt)) fail(`${who}'s photo needs a description`);
  }
  musicians.push({ name, bio, instrument: text(person.instrument), photo, photoAlt: text(person.photoAlt) });
}

const events = [];
for (const [i, item] of list('events.items').entries()) {
  const title = text(item?.title);
  const what = title ? `event "${title}"` : `event ${i + 1}`;
  if (!title) { fail(`event ${i + 1} has no title`); continue; }
  const date = text(item.date).slice(0, 10);
  const [y, m, d] = date.split('-').map(Number);
  const day = new Date(Date.UTC(y, m - 1, d));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || day.getUTCMonth() !== m - 1) { fail(`${what} needs a date`); continue; }
  const link = text(item.link);
  if (link && !/^https?:\/\/[^\s<>"]+$/.test(link)) { fail(`${what}: the link must start with https://`); continue; }
  if (text(item.note).length > 400) fail(`${what}: the note is ${text(item.note).length} characters; keep it to 400`);
  // Any number of recordings from the gathering, each with its own player.
  const given = Array.isArray(item.recordings) ? item.recordings : [];
  const recordings = [];
  for (const [j, rec] of given.entries()) {
    if (!text(rec?.audio)) { fail(`${what}: recording ${j + 1} has no audio file`); continue; }
    const src = mediaPath(rec.audio, 'content/audio', `${what}, recording ${j + 1}`);
    const fallback = given.length > 1 ? `Recording ${j + 1} from ${title}` : `A moment from ${title}`;
    if (src) recordings.push({ src, title: text(rec.title) || fallback });
  }
  events.push({
    title, date, day, link, recordings,
    time: text(item.time), venue: text(item.venue), location: text(item.location), note: text(item.note),
    linkLabel: text(item.linkLabel) || 'Details',
  });
}

// --- Photos ------------------------------------------------------------------

// One warm, slightly matte grade so every photo reads as part of a set:
// muted colour, warm highlights, lifted blacks. Metadata (incl. GPS) is stripped.
const GRADE = [
  '-modulate', '102,70,100',
  '-channel', 'R', '-evaluate', 'multiply', '1.03', '-channel', 'B', '-evaluate', 'multiply', '0.93', '+channel',
  '-sigmoidal-contrast', '2,45%',
  '+level', '6%,97%',
];
const PEOPLE = { quality: 74, grain: 0.12, widths: [640, 1024, 1600] };
const NATURE = { quality: 64, grain: 0, widths: [640, 1024, 1600] };

// Where each photo appears and how it loads. Alt text comes from content.
const SLOTS = {
  hero: { ...PEOPLE, path: 'hero.photo', alt: 'hero.photoAlt', sizes: '(min-width: 1280px) 55vw, 100vw', extra: 'fetchpriority="high"' },
  about: { ...PEOPLE, path: 'about.photo', alt: 'about.photoAlt', sizes: '(min-width: 900px) 40vw, 100vw', extra: 'loading="lazy" decoding="async"' },
  interlude: { ...NATURE, path: 'interlude.photo', sizes: '100vw', extra: 'loading="lazy" decoding="async"' },
  booking: { ...PEOPLE, widths: [640, 1024], path: 'booking.photo', alt: 'booking.photoAlt', sizes: '(min-width: 960px) 24rem, 100vw', extra: 'loading="lazy" decoding="async"' },
  newsletter: { ...PEOPLE, path: 'newsletter.photo', alt: 'newsletter.photoAlt', sizes: '(min-width: 900px) 40vw, 100vw', extra: 'loading="lazy" decoding="async"' },
};
for (const slot of Object.values(SLOTS)) slot.source = mediaPath(get(slot.path), 'content/photos', slot.path);
// A portrait for each musician who has one.
musicians.forEach((person, i) => {
  if (!person.photo) return;
  person.slot = `musician-${i + 1}`;
  SLOTS[person.slot] = { ...PEOPLE, widths: [640, 1024], source: person.photo, altText: person.photoAlt, sizes: '(min-width: 900px) 24rem, 100vw', extra: 'loading="lazy" decoding="async"' };
});

if (errors.length) {
  console.error(`The site wasn't built. Fix these in content/ (or in Pages CMS):\n${errors.map((e) => `  - ${e}`).join('\n')}`);
  process.exit(1);
}

// ImageMagick 7 is `magick`; Ubuntu's ImageMagick 6 is `convert` and `identify`.
const IM7 = (() => { try { execFileSync('magick', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const convert = (args) => execFileSync(IM7 ? 'magick' : 'convert', args, { stdio: ['ignore', 'ignore', 'inherit'] });
const identify = (file, format) => execFileSync(IM7 ? 'magick' : 'identify', [...(IM7 ? ['identify'] : []), '-format', format, file]).toString().trim();

mkdirSync(CACHE, { recursive: true });
const RECIPE = JSON.stringify(GRADE) + '|v1';
const hashOf = (file, settings) => createHash('sha256').update(readFileSync(file)).update(RECIPE + JSON.stringify(settings)).digest('hex').slice(0, 10);

function processPhoto(name, slot) {
  const file = join(ROOT, slot.source);
  const key = hashOf(file, [slot.quality, slot.grain, slot.widths]);
  // Width after applying the camera's rotation, so portrait phone photos size correctly.
  const srcWidth = Number(execFileSync(IM7 ? 'magick' : 'convert', [file, '-auto-orient', '-format', '%w', 'info:']).toString());
  const widths = [...new Set(slot.widths.map((w) => Math.min(w, srcWidth)))];
  const files = [];
  for (const w of widths) {
    const out = `${name}-${key}-${w}.webp`;
    const cached = join(CACHE, out);
    if (!existsSync(cached)) {
      convert([file, '-auto-orient', '-strip', '-colorspace', 'sRGB', ...GRADE,
        '-resize', `${w}x>`, '-attenuate', String(slot.grain), '+noise', 'Gaussian',
        '-quality', String(slot.quality), '-define', 'webp:method=6', cached]);
      console.log(`  photo  ${out}`);
    }
    files.push({ w, out, cached });
  }
  const largest = files.at(-1);
  const [width, height] = identify(largest.cached, '%w %h').split(' ').map(Number);
  return { files, width, height, key };
}

function socialPreview(slot) {
  const file = join(ROOT, slot.source);
  const out = join(CACHE, `social-${hashOf(file, 'social-top')}.jpg`);
  if (!existsSync(out)) {
    // Cropped from the bottom only, so nobody's head is trimmed.
    convert([file, '-auto-orient', '-strip', ...GRADE, '-resize', '1200x', '-gravity', 'north',
      '-crop', '1200x630+0+0', '+repage', '-quality', '82', out]);
    console.log('  photo  social preview');
  }
  return out;
}

// --- Output -----------------------------------------------------------------

const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const paragraphs = (v, indent) => text(v).split(/\n\s*\n/).map((p) => `<p>${esc(p.replace(/\s*\n\s*/g, ' '))}</p>`).join(`\n${indent}`);

rmSync(DIST, { recursive: true, force: true });
mkdirSync(join(DIST, 'assets', 'img', 'photos'), { recursive: true });
cpSync(join(ROOT, 'assets'), join(DIST, 'assets'), { recursive: true });
copyFileSync(join(ROOT, 'site.config.js'), join(DIST, 'site.config.js'));

const photos = {};
for (const [name, slot] of Object.entries(SLOTS)) {
  photos[name] = processPhoto(name, slot);
  for (const f of photos[name].files) copyFileSync(f.cached, join(DIST, 'assets', 'img', 'photos', f.out));
}
// The name carries the image's hash: apps that show link previews keep the old
// picture for as long as its address stays the same.
const socialCached = socialPreview(SLOTS.booking);
const socialName = `social-preview-${createHash('sha256').update(readFileSync(socialCached)).digest('hex').slice(0, 10)}.jpg`;
copyFileSync(socialCached, join(DIST, 'assets', 'img', socialName));

for (const src of new Set([...excerpts.map((r) => r.src), ...events.flatMap((e) => e.recordings.map((r) => r.src))].filter(Boolean))) {
  mkdirSync(join(DIST, dirname(src)), { recursive: true });
  copyFileSync(join(ROOT, src), join(DIST, src));
}

function photoTag(name, indent) {
  const slot = SLOTS[name], p = photos[name];
  const url = (f) => `assets/img/photos/${f.out}`;
  const mid = p.files.find((f) => f.w === 1024) || p.files.at(-1);
  const alt = esc(slot.altText ?? (slot.alt ? text(get(slot.alt)) : ''));
  return [
    `<img${slot.className ? ` class="${slot.className}"` : ''} srcset="${p.files.map((f) => `${url(f)} ${f.w}w`).join(', ')}"`,
    `     sizes="${slot.sizes}"`,
    `     src="${url(mid)}" width="${p.width}" height="${p.height}" ${slot.extra}`,
    `     alt="${alt}">`,
  ].join(`\n${indent}`);
}

// --- Musicians and events ------------------------------------------------------

// Whole sections written here rather than in the template, because they are
// lists and disappear when empty.
const blocks = { musicians: '', excerpt: '', events: '', navEvents: '', announce: '' };

// One player. `indent` is the leading space of its first line.
const playerTag = (r, indent, event) => `${indent}<div class="sample" data-sample data-src="${esc(r.src)}" data-title="${esc(r.title)}"${r.credit ? ` data-credit="${esc(r.credit)}"` : ''}${event ? ` data-event="${event}"` : ''} hidden>
${indent}  <div class="player">
${indent}    <button type="button" class="player__toggle" data-excerpt-toggle>
${indent}      <svg viewBox="0 0 24 24" aria-hidden="true" class="icon-play"><path d="M8 5.5v13l10.5-6.5z"/></svg>
${indent}      <svg viewBox="0 0 24 24" aria-hidden="true" class="icon-pause"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z"/></svg>
${indent}    </button>
${indent}    <div class="player__body">
${indent}      <p class="player__title" data-excerpt-title></p>
${indent}      <div class="player__timeline">
${indent}        <input type="range" min="0" max="100" step="0.1" value="0" data-excerpt-seek disabled>
${indent}        <span class="player__time" data-excerpt-time>0:00</span>
${indent}      </div>
${indent}      <p class="player__credit" data-excerpt-credit></p>
${indent}    </div>
${indent}  </div>
${indent}  <p class="player__error" role="status" data-excerpt-status></p>
${indent}</div>
${indent}<noscript><p class="event__link"><a class="text-link" href="${esc(r.src)}">Listen: ${esc(r.title)}</a></p></noscript>`;

if (excerpts.length) {
  const note = text(get('excerpt.note'));
  blocks.excerpt = `<!-- Recordings: shown only when content/site.json turns them on. -->
    <section id="listen" class="section excerpt" aria-labelledby="excerpt-heading">
      <h2 id="excerpt-heading">${esc(text(get('excerpt.heading')))}</h2>${note ? `\n      <p class="excerpt__note">${esc(note)}</p>` : ''}
${excerpts.map((r) => playerTag(r, '      ', 'excerpt_played')).join('\n')}
    </section>`;
}

// The instrument's line from the graphic score, when the instrument is one of ours.
const scoreMark = (instrument) => {
  const mark = /cello/i.test(instrument) ? 'cello' : /violin|viola|fiddle/i.test(instrument) ? 'violin' : /percussion|drum/i.test(instrument) ? 'percussion' : '';
  return mark ? `<img class="musician__mark" src="assets/img/score/${mark}.svg" alt="" width="600" height="40">` : '';
};

if (musicians.length) {
  const cards = musicians.map((person) => [
    '        <li class="musician">',
    person.slot ? `          <figure class="musician__photo">\n            ${photoTag(person.slot, '            ')}\n          </figure>` : '',
    scoreMark(person.instrument) && `          ${scoreMark(person.instrument)}`,
    `          <h3 class="musician__name">${esc(person.name)}</h3>`,
    person.instrument && `          <p class="musician__instrument">${esc(person.instrument)}</p>`,
    `          ${paragraphs(person.bio, '          ')}`,
    '        </li>',
  ].filter(Boolean).join('\n')).join('\n');
  blocks.musicians = `<!-- The musicians -->
    <section id="musicians" class="section musicians" aria-labelledby="musicians-title">
      <h2 id="musicians-title">${esc(text(get('musicians.heading')) || 'The musicians')}</h2>
      <ul class="musicians__list">
${cards}
      </ul>
    </section>`;
}

if (events.length) {
  const fmt = (options) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...options });
  const eventItem = (e) => {
    const where = [fmt({ weekday: 'long' }).format(e.day), e.time, [e.venue, e.location].filter(Boolean).join(', ')].filter(Boolean);
    return [
      `          <li class="event" data-date="${e.date}">`,
      `            <time class="event__date" datetime="${e.date}"><span class="event__day">${fmt({ month: 'long', day: 'numeric' }).format(e.day)}</span> <span class="event__year">${e.day.getUTCFullYear()}</span></time>`,
      '            <div class="event__body">',
      `              <h4 class="event__title">${esc(e.title)}</h4>`,
      `              <p class="event__where">${where.map(esc).join(' · ')}</p>`,
      e.note && `              <p class="event__note">${esc(e.note)}</p>`,
      e.link && `              <p class="event__link"><a class="text-link" href="${esc(e.link)}" rel="noopener">${esc(e.linkLabel)}</a></p>`,
      ...e.recordings.map((r) => playerTag(r, '              ')),
      '            </div>',
      '          </li>',
    ].filter(Boolean).join('\n');
  };
  // Sorted here by the build's date; the page sorts again by the visitor's
  // date, so an event moves to Previous the day after it happens.
  const today = new Date().toISOString().slice(0, 10);
  const upcoming = events.filter((e) => e.date >= today).sort((a, b) => a.date.localeCompare(b.date));
  const past = events.filter((e) => e.date < today).sort((a, b) => b.date.localeCompare(a.date));
  const hide = (yes) => (yes ? ' hidden' : '');
  blocks.navEvents = '<li class="nav__extra"><a href="#events">Events</a></li>';
  // The bar above the header. One link per upcoming event; only the first
  // still to come is shown (styles.css), and the page hides those that have passed.
  blocks.announce = upcoming.map((e) => {
    const details = [fmt({ weekday: 'long', month: 'long', day: 'numeric' }).format(e.day), e.time, e.venue || e.location].filter(Boolean);
    return `<a class="announce" href="#events" data-announce data-date="${e.date}"><span class="announce__label">Next gathering</span> <span class="announce__details">${details.map(esc).join(' · ')}</span></a>`;
  }).join('\n  ');
  blocks.events = `<!-- Events -->
    <section id="events" class="section events" aria-labelledby="events-title" data-events>
      <div class="events__inner">
        <h2 id="events-title">${esc(text(get('events.heading')) || 'Gatherings')}</h2>
        <div class="events__group" data-events-upcoming>
          <h3 class="events__label">Upcoming</h3>
          <ol class="events__list"${hide(!upcoming.length)}>
${upcoming.map(eventItem).join('\n')}
          </ol>
          <p class="events__empty"${hide(upcoming.length)}>${esc(text(get('events.upcomingEmpty')) || 'No dates announced right now.')} <a href="#stay-in-touch">Hear about the next gathering</a>.</p>
        </div>
        <div class="events__group" data-events-past${hide(!past.length)}>
          <h3 class="events__label">Previous</h3>
          <ol class="events__list">
${past.map(eventItem).join('\n')}
          </ol>
        </div>
      </div>
    </section>`;
}

function render(template) {
  const src = readFileSync(join(ROOT, 'templates', template), 'utf8');
  // Line by line, so multi-line output keeps the placeholder's indent.
  return src.split('\n').map((line) => {
    const indent = line.match(/^[ \t]*/)[0];
    return line.replace(/\{\{\s*(?:(\w+)\s+)?([\w.]+)\s*\}\}/g, (_, helper, path) => {
      switch (helper) {
        case undefined: {
          const v = get(path);
          if (typeof v !== 'string') throw new Error(`${template}: {{${path}}} has no text in content`);
          return esc(text(v));
        }
        case 'paragraphs': return paragraphs(get(path), indent);
        case 'photo': return photoTag(path, indent);
        case 'social': return socialName;
        case 'site': return SITE_URL;
        case 'block': return blocks[path];
        case 'caption': return text(get(path)) ? `\n${indent}<figcaption>${esc(text(get(path)))}</figcaption>` : '';
        case 'sections': return get(path).map((s) =>
          `    <h2>${esc(text(s.heading))}</h2>\n    ${paragraphs(s.text, '    ')}`).join('\n\n');
        default: throw new Error(`${template}: unknown helper {{${helper} ${path}}}`);
      }
    });
  }).join('\n');
}

// What search engines read: who the band is, and each upcoming event.
// Placeholder entries are left out, so sample content is never presented as fact.
{
  const real = (...values) => !values.some((v) => /^placeholder\b/i.test(v));
  const band = { '@type': 'MusicGroup', '@id': `${SITE_URL}/#band`, name: 'Parallel Wave Ensemble', url: `${SITE_URL}/` };
  const today = new Date().toISOString().slice(0, 10);
  const graph = [
    {
      ...band,
      description: text(get('meta.description')),
      image: `${SITE_URL}/assets/img/${socialName}`,
      genre: 'Improvised music',
      ...(text(site.basedIn) && { location: { '@type': 'Place', address: text(site.basedIn) } }),
      ...(contactEmail && { email: contactEmail }),
      ...(social.length && { sameAs: social.map((s) => s.url) }),
      member: musicians.filter((m) => real(m.bio) && !/’s name$/.test(m.name)).map((m) => ({
        '@type': 'OrganizationRole',
        ...(m.instrument && { roleName: m.instrument }),
        member: { '@type': 'Person', name: m.name },
      })),
    },
    ...events.filter((e) => e.date >= today && real(e.title, e.note) && (e.venue || e.location)).map((e) => ({
      '@type': 'MusicEvent',
      name: e.title,
      startDate: e.date,
      eventStatus: 'https://schema.org/EventScheduled',
      eventAttendanceMode: 'https://schema.org/OfflineEventAttendanceMode',
      location: { '@type': 'Place', name: e.venue || e.location, ...(e.location && { address: e.location }) },
      ...(e.note && { description: e.note }),
      url: e.link || `${SITE_URL}/#events`,
      performer: { '@id': band['@id'] },
    })),
  ];
  if (!graph[0].member.length) delete graph[0].member;
  const json = JSON.stringify({ '@context': 'https://schema.org', '@graph': graph }, null, 2).replace(/</g, '\\u003c');
  blocks.structuredData = `<script type="application/ld+json">\n${json}\n  </script>`;
}

for (const page of ['index.html', 'privacy.html', '404.html', 'subscribed.html', 'confirmed.html']) {
  const html = render(page);
  if (/\{\{/.test(html)) throw new Error(`${page}: a placeholder was left unfilled`);
  writeFileSync(join(DIST, page), html);
}

// For search engines: every page may be read, and these are the pages.
writeFileSync(join(DIST, 'robots.txt'), `User-agent: *\nAllow: /\n\nSitemap: ${SITE_URL}/sitemap.xml\n`);
writeFileSync(join(DIST, 'sitemap.xml'), `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <url><loc>${SITE_URL}/</loc></url>
  <url><loc>${SITE_URL}/privacy.html</loc></url>
</urlset>
`);

// Settings the page's scripts read (footer links).
writeFileSync(join(DIST, 'assets', 'js', 'site-content.js'),
  `// Generated by tools/build.mjs from content/site.json.\nexport default ${JSON.stringify({ contactEmail, social }, null, 2)};\n`);

console.log(`Built dist/ (${Object.keys(photos).length} photos, ${excerpts.length} recordings in Listen).`);
