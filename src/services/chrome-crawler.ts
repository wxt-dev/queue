import { createLogger } from "@aklinker1/logger";
import { HTMLAnchorElement, HTMLElement, parseHTML } from "linkedom";
import { withLock } from "superlock";

import { ExtensionStoreName } from "../enums";
import { buildScreenshotUrl } from "../utils/urls";

const logger = createLogger("chrome-crawler");

/**
 * Each Chrome Web Store page is ~600KB of HTML. Fetching and parsing hundreds of them at once (e.g.
 * a cold cache + a large `chromeExtensions(ids: [...])` query) buffers every response body and
 * generates a lot of parser garbage at the same time, which can OOM small servers. Limit how many
 * are in flight at once.
 */
const MAX_CONCURRENT_CRAWLS = 10;
const limitCrawls = withLock(MAX_CONCURRENT_CRAWLS);

export function crawlExtension(
  id: string,
  lang: string,
  canGenerateTestFixture = false,
): Promise<Gql.ChromeExtension | undefined> {
  return limitCrawls(() => crawlExtensionUnlimited(id, lang, canGenerateTestFixture));
}

async function crawlExtensionUnlimited(
  id: string,
  lang: string,
  canGenerateTestFixture: boolean,
): Promise<Gql.ChromeExtension | undefined> {
  logger.info("Start", { id, lang });
  const url = `https://chromewebstore.google.com/detail/${id}?hl=${lang}`;
  const res = await fetch(url, {
    headers: {
      // Without a user agent, the request is stuck in a 302 redirect loop
      "User-Agent":
        // Firefox:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:123.0) Gecko/20100101 Firefox/123.0",
    },
  });
  if (res.status !== 200) return;

  const html = await res.text();
  if (!canGenerateTestFixture) {
    // Uncomment to debug HTML or generate new test fixture
    // const date = new Date();
    // const dateString = `${date.getFullYear()}-${(date.getMonth() + 1).toString().padStart(2, "0")}-${date.getDate().toString().padStart(2, "0")}`;
    // Bun.write(
    //   `src/services/__tests__/fixtures/chrome-web-store/.new/${dateString}-${id}.html`,
    //   html,
    // );
  }

  const parsed = parseHTML(html);
  const document = parsed.document as HTMLElement;

  if (document.querySelector("section") == null) {
    // Extension is unavailable, ID no longer exists
    return undefined;
  }

  const name = tryExtract("name", validateNonEmptyString, [
    () => metaContent(document, "property=og:title")?.replace(/ - Chrome Web Store$/, ""),
  ]);
  const storeUrl = tryExtract("storeUrl", validateNonEmptyString, [
    () => metaContent(document, "property=og:url"),
  ]);
  const iconUrl = tryExtract("iconUrl", validateNonEmptyString, [
    () => metaContent(document, "property=og:image")?.replace(/=.+?$/, "=s256"),
  ]);
  const shortDescription = tryExtract("shortDescription", validateNonEmptyString, [
    () => metaContent(document, "property=og:description"),
  ]);

  // Header

  const weeklyActiveUsersText = tryExtract("weeklyActiveUsers", validateInt, [
    // Newer layout: <div><span>200K</span><span>users</span></div>
    () => {
      const label = [...document.querySelectorAll("main > * > section:first-child span")].find(
        (span) => span.textContent.trim() === "users",
      );
      if (!label) throw Error("Users label not found");
      return parseAbbreviatedNumber(label.previousElementSibling?.textContent);
    },
    () => {
      // Find the header div whose text contains " users" (resilient to DOM reordering)
      const headerDivs = document.querySelectorAll(
        "main > * > section:first-child > section > div > div",
      );
      let userCountRow: HTMLElement | null = null;
      for (const div of headerDivs) {
        if ((div as HTMLElement).textContent?.includes(" users")) {
          userCountRow = div as HTMLElement;
          break;
        }
      }
      // Extensions with zero users don't have any text in the div
      if (!userCountRow) return 0;

      removeAnchorChildren(userCountRow);
      return (
        userCountRow?.textContent
          // "W,XYZ+ users"
          ?.replace(" users", "")
          .replaceAll(",", "")
          .replace("+", "")
      );
    },
  ]);
  const weeklyActiveUsers = Number(weeklyActiveUsersText);

  const rating = tryExtract("rating", validateFloat, [
    // The header row's position shifts when badges (e.g. "Featured") are present
    () => document.querySelector("main > * > section:first-child span.Vq0ZA")?.textContent,
    () =>
      document.querySelector(
        "main > * > section:first-child > section > div > div:nth-child(2) > span > span > span",
      )?.textContent,
    () => (document.querySelector("body").textContent.includes("No ratings") ? 0 : undefined),
  ]);

  const reviewCount = tryExtract("reviewCount", validateInt, [
    // Newer layout: <a>2.8K ratings</a>
    () => {
      const link = [...document.querySelectorAll("main > * > section:first-child a")].find((a) =>
        /^[\d.,]+[KM]? ratings?$/i.test(a.textContent.trim()),
      );
      return parseAbbreviatedNumber(link?.textContent.trim().replace(/ ratings?$/i, ""));
    },
    () =>
      document
        .querySelector(
          "main > * > section:first-child > section > div > div:nth-child(2) > span > span > span:last-child > a",
        )
        ?.textContent?.replace(" ratings", ""),
    () => (document.querySelector("body").textContent.includes("No ratings") ? 0 : undefined),
  ]);

  const version = tryExtract("version", validateNonEmptyString, [
    () => {
      const listItems = [...document.querySelectorAll("main > * > section:nth-child(5) li")];
      const li = listItems.find((item) => item.textContent.includes("Version"));
      return li?.querySelector(":scope > *:last-child")?.textContent;
    },
  ]);

  const lastUpdated = tryExtract("lastUpdated", validateNonEmptyString, [
    () => {
      const listItems = [...document.querySelectorAll("main > * > section:nth-child(5) li")];
      const li = listItems.find((item) => item.textContent.includes("Updated"));
      return li?.querySelector(":scope > *:last-child")?.textContent;
    },
  ]);

  const longDescription = tryExtract("longDescription", validateNonEmptyString, [
    () =>
      document
        .querySelector("main > * > section:nth-child(3) p:last-child")
        ?.textContent?.replaceAll("\n\n", "\n"),
  ]);

  const extractScreenshots = (includeCarousel: boolean): Gql.Screenshot[] => {
    const screenshots = [...document.querySelectorAll("div[data-media-url]")]
      .filter((div) => div.getAttribute("data-is-video") === "false")
      // The main carousel contains cloned slides at both ends for infinite scrolling, so by
      // default only use the preview thumbnails, which are listed exactly once.
      .filter((div) => includeCarousel || !div.closest('[role="region"]'))
      .map<Gql.Screenshot>((div) => {
        const index = parseInt(div.getAttribute("data-slide-index"));
        return {
          index,
          rawUrl: div.getAttribute("data-media-url") + "=s1280", // "s1280" gets the full resolution
          indexUrl: buildScreenshotUrl(ExtensionStoreName.ChromeWebStore, id, index),
        };
      });
    if (!includeCarousel) return screenshots;

    // Remove duplicates from the carousel's cloned slides
    return [...new Map(screenshots.map((s) => [s.index, s])).values()].sort(
      (a, b) => a.index - b.index,
    );
  };
  const screenshots = tryExtract("screenshots", validateGqlScreenshots, [
    () => extractScreenshots(false),
    () => extractScreenshots(true),
  ]);

  const result: Gql.ChromeExtension = {
    id,
    name,
    iconUrl,
    storeUrl,
    users: weeklyActiveUsers,
    weeklyActiveUsers,
    lastUpdated,
    version,
    shortDescription,
    longDescription,
    rating,
    reviewCount,
    screenshots,
  };
  logger.debug("Crawl complete", { id, result });
  return result;
}

function metaContent(document: HTMLElement, attrSelector: string): string | undefined {
  return document.querySelector(`meta[${attrSelector}]`)?.getAttribute("content").trim();
}

/**
 * Try each of the different functions, collecting errors, and return the first value that can be
 * parsed correctly. If no options succeed, return an error containing all the errors in it's
 * cause.
 */
function tryExtract<T>(field: string, validate: (value: any) => T, extractors: (() => any)[]): T {
  const errors: Error[] = [];
  for (const extract of extractors) {
    try {
      const result = extract();
      return validate(result);
    } catch (error) {
      errors.push(error as Error);
    }
  }
  if (errors.length > 0) logger.error("Crawl errors", { errors });
  throw new Error(`Could not extract "${field}" from HTML`, { cause: errors });
}

/** Parses counts like "2.8K", "1M", or "1,234". Returns undefined when unparsable. */
function parseAbbreviatedNumber(text: string | undefined | null): number | undefined {
  const match = text
    ?.trim()
    .replaceAll(",", "")
    .match(/^([\d.]+)([KMB]?)\+?$/i);
  if (!match) return undefined;
  const multiplier = { "": 1, K: 1e3, M: 1e6, B: 1e9 }[match[2]!.toUpperCase()]!;
  return Math.round(parseFloat(match[1]!) * multiplier);
}

function validateInt(value: any): number {
  const int = parseInt(value);
  if (isNaN(int)) throw Error(`"${value}" was not an integer`);
  return int;
}

function validateFloat(value: any): number {
  const float = parseFloat(value);
  if (isNaN(float)) throw Error(`"${value}" was not an float`);
  return float;
}

function validateNonEmptyString(value: any): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`"${value}" was not a non-empty string`);
  }
  return value.trim();
}

function validateGqlScreenshots(value: any): Gql.Screenshot[] {
  if (!Array.isArray(value)) {
    throw new Error(`Screenshots must be an array`);
  }
  if (value.length === 0) {
    throw new Error(`Screenshots array cannot be empty`);
  }
  return value.map((screenshot: any) => {
    if (typeof screenshot !== "object" || screenshot === null) {
      throw new Error(`Each screenshot must be an object`);
    }
    const index = validateInt(screenshot.index);
    if (index < 0) throw Error("Screenshot index missing");
    const rawUrl = validateNonEmptyString(screenshot.rawUrl);
    const indexUrl = validateNonEmptyString(screenshot.indexUrl);
    return {
      index,
      rawUrl,
      indexUrl,
    };
  });
}

function removeAnchorChildren(element: HTMLElement | null | undefined): void {
  element?.querySelectorAll("a").forEach((anchor: HTMLAnchorElement) => anchor.remove());
}
