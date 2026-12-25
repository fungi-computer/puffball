/**
 * Every Site has a host of its own: one DNS label beside the App origin, such
 * as `monday-launch-acme.fungi.dev`. The label is stored whole and only looked
 * up, never taken apart, so nothing in it needs a meaning.
 */
const longestLabel = 63;

/** `apps-staging.example` keeps its Sites on `<label>--sites-staging.example`, one level deep. */
function siteHostSuffix(appOrigin: string): string {
  const { hostname } = new URL(appOrigin);
  const staged = /^apps-([a-z0-9-]+)(\..+)$/u.exec(hostname);
  return staged?.[1] !== undefined && staged[2] !== undefined
    ? `--sites-${staged[1]}${staged[2]}`
    : `.${hostname}`;
}

/** The Site's address, for a label that `siteLabel` made. */
export function siteUrl(appOrigin: string, label: string): string {
  const url = new URL(appOrigin);
  url.hostname = `${label}${siteHostSuffix(appOrigin)}`;
  return url.href;
}

/**
 * The label a request asks for, or null when its host is not under the App
 * domain at all. The whole domain beside the App origin belongs to Sites, so a
 * host there that cannot be one still answers with a label, one no Site has.
 */
export function siteLabelOf(requestUrl: string, appOrigin: string) {
  // `name.fungi.dev.`, with the final dot, is the same host.
  const hostname = new URL(requestUrl).hostname.replace(/\.$/u, "");
  const app = new URL(appOrigin).hostname;
  const suffix = siteHostSuffix(appOrigin);
  if (hostname === app || !hostname.endsWith(suffix.slice(suffix.indexOf("."))))
    return null;
  return hostname.endsWith(suffix) ? hostname.slice(0, -suffix.length) : "";
}

/** A readable label: the Site's name, cut to fit, then what makes it this one. */
export function siteLabel(
  appOrigin: string,
  name: string,
  end: string,
): string {
  const suffix = siteHostSuffix(appOrigin);
  const taken = suffix.startsWith("--") ? suffix.indexOf(".") : 0;
  const slug = name
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/gu, "-")
    .slice(0, longestLabel - taken - end.length - 1)
    .replaceAll(/^-|-$/gu, "");
  return `${slug || "site"}-${end}`;
}

const viewAlphabet = "abcdefghijklmnopqrstuvwxyz234567";
const viewLabelPattern = /^v--[a-z2-7]{26}$/u;

/** 130 random bits, as letters and digits a host name can hold. */
export const viewToken = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(26)), (byte) =>
    viewAlphabet.charAt(byte % viewAlphabet.length),
  ).join("");

/**
 * A label for looking at a page for a few minutes. No Site can have one:
 * `siteLabel` never writes two hyphens in a row.
 */
export const viewLabel = (): string => `v--${viewToken()}`;

/** Whether a label names a view. It is then never looked up as a Site. */
export const isViewLabel = (label: string): boolean =>
  viewLabelPattern.test(label);

/**
 * What a page may do inside an App's window. It has no origin of its own, and
 * unlike an App it opens no dialogs: one would cover the whole desktop.
 */
export const pageFrameSandbox =
  "allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms";
