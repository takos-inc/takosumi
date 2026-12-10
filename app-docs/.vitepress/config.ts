import { readFileSync } from "node:fs";
import path from "node:path";
import type { DefaultTheme, UserConfig } from "vitepress";
// app-docs has no node_modules of its own; these helpers import nothing at
// runtime and are shared with the software docs. The self-host image's app-docs
// stage copies them (deploy/node-postgres/Dockerfile).
import { scrollableTables } from "../../docs/.vitepress/scrollable-tables";
import { firstParagraphText, wrappedLines } from "../../docs/.vitepress/wrapped-lines";

// Pages rarely carry a frontmatter description. Fall back to the first prose
// paragraph of the Markdown source so a search result or a shared link
// describes the actual page rather than repeating the site blurb.
function firstParagraph(srcDir: string, relativePath: string): string | undefined {
  try {
    return firstParagraphText(readFileSync(path.join(srcDir, relativePath), "utf8"));
  } catch {
    // Fall back to the site-level description below.
  }
  return undefined;
}

const nav: DefaultTheme.NavItem[] = [
  { text: "Overview", link: "/" },
  { text: "Pricing", link: "/pricing" },
  { text: "Resources", link: "/resources" },
  { text: "Endpoints", link: "/endpoints" },
  { text: "Support", link: "/support" },
  { text: "SLA", link: "/sla" },
  { text: "Software docs", link: "https://takosumi.com/docs/" },
];

const sidebar: DefaultTheme.SidebarMulti = {
  "/": [
    {
      text: "Takosumi hosted service",
      items: [
        { text: "Overview", link: "/" },
        { text: "Pricing", link: "/pricing" },
        { text: "Resources", link: "/resources" },
        { text: "Endpoints", link: "/endpoints" },
        { text: "Support", link: "/support" },
        { text: "SLA", link: "/sla" },
      ],
    },
  ],
};

const base = process.env.VITEPRESS_BASE ?? "/docs/";

const config: UserConfig = {
  title: "Takosumi",
  description: "Takosumi hosted service documentation",
  lang: "en-US",
  // Local-search indexing mutates MiniSearch as pages finish. A single worker
  // keeps document ids and content-hashed chunks reproducible for release pins.
  buildConcurrency: 1,
  base,
  head: [
    ["link", { rel: "icon", type: "image/png", href: `${base}tako.png` }],
    ["meta", { property: "og:type", content: "website" }],
    ["meta", { property: "og:site_name", content: "Takosumi" }],
    ["meta", { name: "twitter:card", content: "summary_large_image" }],
  ],
  transformPageData(pageData, { siteConfig }) {
    // A frontmatter or head: description is already set; keep it.
    if (pageData.description) return;
    const description = firstParagraph(siteConfig.srcDir, pageData.relativePath);
    // VitePress writes <meta name="description"> without escaping, so a
    // straight double quote from the prose would end the attribute.
    if (description) return { description: description.replace(/"/gu, "”") };
  },
  // `description` is the page's own, from transformPageData, when it has one.
  transformHead({ pageData, title, description }) {
    const route = pageData.relativePath
      .replace(/(^|\/)index\.md$/u, "$1")
      .replace(/\.md$/u, "");
    const pageUrl = new URL(`${base}${route}`, "https://app.takosumi.com/").href;
    const ogImageUrl = new URL(`${base}og-cover.png`, "https://app.takosumi.com/").href;
    return [
      ["meta", { property: "og:title", content: title }],
      ["meta", { property: "og:description", content: description }],
      ["meta", { property: "og:locale", content: "en_US" }],
      ["meta", { property: "og:url", content: pageUrl }],
      ["link", { rel: "canonical", href: pageUrl }],
      ["meta", { property: "og:image", content: ogImageUrl }],
      ["meta", { property: "og:image:type", content: "image/png" }],
      ["meta", { property: "og:image:width", content: "1200" }],
      ["meta", { property: "og:image:height", content: "630" }],
      ["meta", { name: "twitter:title", content: title }],
      ["meta", { name: "twitter:description", content: description }],
      ["meta", { name: "twitter:image", content: ogImageUrl }],
    ];
  },
  markdown: {
    // The default github-light tokens and github-dark comments fall below 4.5:1
    // on the code block background; these keep every token above it.
    theme: { light: "github-light-high-contrast", dark: "github-dark-default" },
    config(md) {
      wrappedLines(md);
      scrollableTables(md);
    },
  },
  cleanUrls: true,
  // Published hosted docs depend on pinned source bytes, not available Git history.
  lastUpdated: false,
  vue: {
    features: {
      componentIdGenerator(filepath, source, isProduction, getHash) {
        // Vite resolves the bundled theme through its physical dependency path.
        // Keep that package's client component names independent of the checkout.
        const clientPath = /(?:^|\/)(node_modules\/vitepress\/dist\/client\/.+)$/u.exec(filepath)?.[1];
        return getHash((clientPath ?? filepath) + (isProduction ? source : ""));
      },
    },
  },
  vite: {
    build: {
      target: "esnext",
      chunkSizeWarningLimit: 700,
    },
    server: {
      allowedHosts: [
        ".takosumi.test",
        ".takos.test",
        ".yurucommu.test",
        "yurucommu.test",
      ],
    },
  },
  sitemap: {
    hostname: "https://app.takosumi.com/docs/",
  },
  themeConfig: {
    // Same mark as app.takosumi.com and the landing (website/public/tako.png).
    logo: "/tako.png",
    nav,
    sidebar,
    outline: { label: "On this page" },
    docFooter: { prev: "Previous", next: "Next" },
    lastUpdatedText: "Last updated",
    darkModeSwitchLabel: "Theme",
    sidebarMenuLabel: "Menu",
    returnToTopLabel: "Return to top",
    skipToContentLabel: "Skip to content",
    notFound: {
      title: "Page not found",
      quote: "Check the URL or use search to find a page.",
      linkText: "Home",
    },
    footer: {
      message: "Takosumi hosted service docs",
      copyright: "© Takosumi contributors",
    },
    editLink: {
      pattern: "https://github.com/takos-inc/takosumi/edit/main/app-docs/:path",
      text: "Edit this page on GitHub",
    },
    socialLinks: [
      { icon: "github", link: "https://github.com/takos-inc/takosumi" },
    ],
    search: {
      provider: "local",
    },
  },
};

export default config;
