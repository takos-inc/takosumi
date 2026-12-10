import { readFileSync } from "node:fs";
import path from "node:path";
import { type DefaultTheme, defineConfig } from "vitepress";
import { scrollableTables } from "./scrollable-tables";
import { slugify } from "./slugify";
import { stackedTables } from "./stacked-tables";
import { firstParagraphText, wrappedLines } from "./wrapped-lines";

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
  {
    text: "Getting started",
    link: "/getting-started/quickstart",
    activeMatch: "^/(getting-started/(quickstart|after-adding)|concepts/boundaries)",
  },
  { text: "Concepts", link: "/concepts/", activeMatch: "^/concepts/(?!self-host|boundaries)" },
  { text: "Self-host", link: "/concepts/self-host", activeMatch: "^/(concepts/self-host|self-host/)" },
  { text: "Reference", link: "/reference/api" },
  { text: "Hosted service", link: "https://app.takosumi.com/docs/" },
];

const sidebar: DefaultTheme.SidebarMulti = {
  "/": [
    {
      text: "Getting started",
      items: [
        { text: "Takosumi software", link: "/" },
        { text: "Quickstart", link: "/getting-started/quickstart" },
        { text: "Update, restore, delete", link: "/getting-started/after-adding" },
        { text: "Product boundaries", link: "/concepts/boundaries" },
      ],
    },
    {
      text: "Build",
      items: [
        { text: "Prepare a repository", link: "/getting-started/prepare-repository" },
        { text: "Share an install link", link: "/getting-started/install-link" },
        { text: "Show your app on the home screen", link: "/getting-started/home-launcher" },
        { text: "Run only the API", link: "/getting-started/api-only" },
      ],
    },
    {
      text: "Concepts",
      items: [
        { text: "Overview", link: "/concepts/" },
        { text: "Sources and Capsules", link: "/concepts/sources" },
        { text: "Run model", link: "/concepts/run-model" },
        { text: "State and outputs", link: "/concepts/state-and-outputs" },
        { text: "Scheduled deletion", link: "/concepts/scheduled-uninstall" },
        { text: "Credentials", link: "/concepts/credentials" },
        { text: "Interfaces", link: "/concepts/interfaces" },
        { text: "Usage and billing", link: "/concepts/usage-and-billing" },
      ],
    },
    {
      text: "Self-host",
      items: [
        { text: "Running it yourself", link: "/concepts/self-host" },
        { text: "Putting it on Cloudflare", link: "/self-host/cloudflare" },
        { text: "Putting it on Bun and PostgreSQL", link: "/self-host/bun-postgres" },
        { text: "Operations guide", link: "/self-host/" },
        { text: "Updating Takosumi itself", link: "/self-host/upgrade" },
        { text: "Backup and recovery", link: "/self-host/backup-restore" },
        { text: "Troubleshooting", link: "/self-host/troubleshooting" },
      ],
    },
    {
      text: "Reference",
      items: [
        { text: "API", link: "/reference/api" },
        { text: "CLI", link: "/reference/cli" },
        { text: "Configuration", link: "/reference/configuration" },
        { text: "Repository manifest", link: "/reference/repository-manifest" },
        { text: "Store API", link: "/reference/store-api" },
        { text: "Operator control MCP", link: "/reference/operator-control-mcp" },
        { text: "App Handoff", link: "/reference/app-handoff" },
        { text: "Shared account", link: "/reference/shared-account" },
        { text: "Glossary", link: "/reference/glossary" },
      ],
    },
    // Notes for migrating old data; not part of the current product path.
    {
      text: "Migration notes",
      collapsed: true,
      items: [
        { text: "Resource migration note", link: "/concepts/resources" },
        { text: "Takoform provider boundary", link: "/reference/takoform-host" },
      ],
    },
    {
      text: "Release notes",
      collapsed: true,
      items: [{ text: "v2.0.0", link: "/releases/v2.0.0" }],
    },
  ],
};

const base = process.env.VITEPRESS_BASE ?? "/docs/";

export default defineConfig({
  title: "Takosumi",
  description:
    "A server that adds Git-hosted OpenTofu and Terraform software to the clouds you connect",
  lang: "en-US",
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
    const pageUrl = new URL(`${base}${route}`, "https://takosumi.com/").href;
    const ogImageUrl = new URL(`${base}og-cover.png`, "https://takosumi.com/").href;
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
  // Public docs must not publish product-local design notes or operator runbooks.
  srcExclude: ["internal/**/*.md", "operations/**/*.md"],
  markdown: {
    // The default github-light tokens (red keywords, green headers, orange
    // values) and github-dark comments fall below 4.5:1 on the code block
    // background; these keep every token above it.
    theme: { light: "github-light-high-contrast", dark: "github-dark-default" },
    // Screenshots sit far down long pages; load them as the reader arrives.
    image: { lazyLoading: true },
    anchor: { slugify },
    config(md) {
      wrappedLines(md);
      scrollableTables(md);
      stackedTables(md);
    },
  },
  cleanUrls: true,
  lastUpdated: true,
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
    hostname: "https://takosumi.com/docs/",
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
      message: "AGPL-3.0-only",
      copyright: "© Takosumi contributors",
    },
    editLink: {
      pattern: "https://github.com/takos-inc/takosumi/edit/main/docs/:path",
      text: "Edit this page on GitHub",
    },
    socialLinks: [
      { icon: "github", link: "https://github.com/takos-inc/takosumi" },
    ],
    search: {
      provider: "local",
    },
  },
});
