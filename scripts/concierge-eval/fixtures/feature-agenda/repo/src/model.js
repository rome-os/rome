export class InputError extends Error {}

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^([01]\d|2[0-3]):([0-5]\d)$/;

function checkDate(text) {
  const m = DATE.exec(text);
  if (!m) throw new InputError(`Not a date: ${text}`);
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) {
    throw new InputError(`No such day: ${text}`);
  }
  return text;
}

function checkTime(text) {
  if (!TIME.test(text)) throw new InputError(`Not a time: ${text}`);
  return text;
}

/** A new event, without its id. Throws InputError on bad input. */
export function buildEvent({ date, start, end, title, place }) {
  checkDate(date);
  checkTime(start);
  checkTime(end);
  if (end <= start) throw new InputError("An event ends after it starts");
  const name = (title ?? "").trim();
  if (!name) throw new InputError("An event needs a title");
  return { date, start, end, title: name, ...(place ? { place } : {}) };
}
