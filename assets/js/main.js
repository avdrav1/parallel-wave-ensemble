// Page wiring. Each feature starts independently so one failing (for example,
// audio) never blocks navigation, booking or signup.
import config from '../../site.config.js';

function safely(label, fn) {
  try {
    const result = fn();
    if (result instanceof Promise) result.catch((error) => console.error(`[${label}]`, error));
  } catch (error) {
    console.error(`[${label}]`, error);
  }
}

safely('footer', () => {
  const contact = document.querySelector('[data-contact]');
  if (contact && config.contactEmail) {
    const link = document.createElement('a');
    link.href = `mailto:${config.contactEmail}`;
    link.textContent = config.contactEmail;
    contact.replaceChildren(link);
    contact.hidden = false;
  }
  const social = document.querySelector('[data-social]');
  if (social && config.social?.length) {
    for (const { label, url } of config.social) {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = url;
      a.textContent = label;
      a.rel = 'me noopener';
      li.append(a);
      social.append(li);
    }
    social.hidden = false;
  }
});

safely('composed', () => {
  const line = document.querySelector('[data-composed]');
  const c = window.pweComposition;
  if (!line || !c) return;
  // With ?tone= (for review) the light isn't the visitor's own, so leave out the clock time.
  const when = c.chosen
    ? `the ${c.label}`
    : `your ${c.label}, at ${c.time.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
  line.textContent = `This page was arranged for ${when}. It won’t look quite like this again.`;
  line.hidden = false;
});

safely('forms', () => import('./forms.js').then((m) => m.initForms(config)));

safely('excerpt', () => {
  const section = document.querySelector('[data-excerpt]');
  if (section && config.excerpt?.src) return import('./excerpt.js').then((m) => m.initExcerpt(section, config.excerpt));
});

// Recordings attached to events. Each is its own player; starting one pauses the others.
safely('samples', () => {
  const samples = [...document.querySelectorAll('[data-sample]')];
  if (!samples.length) return;
  return import('./excerpt.js').then((m) => samples.forEach((el, i) =>
    m.initExcerpt(el, { src: el.dataset.src, title: el.dataset.title }, { id: `sample-${i}`, event: 'event_sample_played' })));
});

// Events are sorted when the site is built. Sort them again by the visitor's
// own date, so an event moves from Upcoming to Previous the day after it happens.
safely('events', () => {
  const section = document.querySelector('[data-events]');
  if (!section) return;
  const now = new Date();
  const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const all = [...section.querySelectorAll('.event')];
  const upcoming = all.filter((e) => e.dataset.date >= today).sort((a, b) => a.dataset.date.localeCompare(b.dataset.date));
  const past = all.filter((e) => e.dataset.date < today).sort((a, b) => b.dataset.date.localeCompare(a.dataset.date));
  const upcomingGroup = section.querySelector('[data-events-upcoming]');
  const pastGroup = section.querySelector('[data-events-past]');
  const upcomingList = upcomingGroup.querySelector('.events__list');
  upcomingList.replaceChildren(...upcoming);
  pastGroup.querySelector('.events__list').replaceChildren(...past);
  upcomingList.hidden = !upcoming.length;
  upcomingGroup.querySelector('.events__empty').hidden = upcoming.length > 0;
  pastGroup.hidden = !past.length;
});

safely('instrument', () => {
  const root = document.querySelector('[data-instrument]');
  if (!root) return;
  return import('./instrument/instrument.js')
    .then((m) => m.initInstrument(root, config.instrument))
    .catch((error) => {
      root.hidden = true; // The rest of the page carries on without the instrument.
      throw error;
    });
});
