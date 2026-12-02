/**
 * Structured-data (JSON-LD) builders.
 *
 * Google ignores markup whose `item` / `url` values cannot be resolved, and
 * answer engines (GEO) quote whatever they can parse — so URLs here are always
 * absolute and `@id`s are stable. Prefer these helpers over inline objects so
 * every page emits the same shapes.
 */

const ROOT_DOMAIN = process.env.NEXT_PUBLIC_ROOT_DOMAIN?.trim() || "slugy.co";

export const SITE_URL = `https://${ROOT_DOMAIN}`;
export const SITE_NAME = "Slugy";

export function absoluteUrl(path: string): string {
  return new URL(path, SITE_URL).toString();
}

export interface BreadcrumbItem {
  name: string;
  /** Site-relative path, e.g. "/features/analytics". */
  path: string;
}

export function breadcrumbJsonLd(items: BreadcrumbItem[]) {
  return {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: items.map((item, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: item.name,
      item: absoluteUrl(item.path),
    })),
  };
}

/**
 * schema.org WebPage (or a subtype such as PrivacyPolicy, TermsOfService,
 * CollectionPage, AboutPage). Ties the page to the site-wide WebSite node and
 * tells parsers which section it belongs to.
 */
export function webPageJsonLd(input: {
  path: string;
  name: string;
  description: string;
  type?: string;
  dateModified?: string;
}) {
  const url = absoluteUrl(input.path);
  return {
    "@context": "https://schema.org",
    "@type": input.type ?? "WebPage",
    "@id": `${url}#webpage`,
    url,
    name: input.name,
    description: input.description,
    isPartOf: { "@id": `${SITE_URL}/#website` },
    about: { "@id": `${SITE_URL}/#software` },
    inLanguage: "en-US",
    ...(input.dateModified ? { dateModified: input.dateModified } : {}),
  };
}

/** ItemList for index pages (tools, integrations, alternatives). */
export function itemListJsonLd(input: {
  path: string;
  name: string;
  items: Array<{ name: string; path: string }>;
}) {
  return {
    "@context": "https://schema.org",
    "@type": "ItemList",
    "@id": `${absoluteUrl(input.path)}#itemlist`,
    name: input.name,
    numberOfItems: input.items.length,
    itemListElement: input.items.map((item, index) => ({
      "@type": "ListItem",
      position: index + 1,
      name: item.name,
      url: absoluteUrl(item.path),
    })),
  };
}
