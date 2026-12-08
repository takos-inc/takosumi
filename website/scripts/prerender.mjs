import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { assertHydrationArtifact } from "./assert-hydration-artifact.mjs";

const root = new URL("../", import.meta.url);
const outputPath = new URL(".output/public/index.html", root);
const template = await readFile(outputPath, "utf8");
const appOutlet = "<!--takosumi-prerender-outlet-->";
const hydrationOutlet = "<!--takosumi-hydration-bootstrap-outlet-->";

if (template.split(appOutlet).length !== 2) {
  throw new Error("Expected exactly one Takosumi prerender outlet in the built HTML template");
}
if (template.split(hydrationOutlet).length !== 2) {
  throw new Error("Expected exactly one Takosumi hydration bootstrap outlet in the built HTML template");
}

const { renderApp, renderHydrationBootstrap } = await import(fileURLToPath(new URL(".output/server/entry-server.js", root)));

const routes = [
  {
    pathname: "/",
    outputFile: new URL(".output/public/index.html", root),
    title: "Takosumi",
    canonical: "https://takosumi.com/",
  },
  {
    pathname: "/privacy",
    outputFile: new URL(".output/public/privacy/index.html", root),
    title: "プライバシーポリシー | Takosumi",
    canonical: "https://takosumi.com/privacy",
  },
  {
    pathname: "/terms",
    outputFile: new URL(".output/public/terms/index.html", root),
    title: "利用規約 | Takosumi",
    canonical: "https://takosumi.com/terms",
  },
];

for (const route of routes) {
  let html = template
    .replace(appOutlet, renderApp(route.pathname))
    .replace(hydrationOutlet, renderHydrationBootstrap())
    .replace('data-prerendered="false"', 'data-prerendered="true"');
  if (route.pathname !== "/") {
    html = html
      .replace("<title>Takosumi</title>", `<title>${route.title}</title>`)
      .replace(
        '<link rel="canonical" href="https://takosumi.com/" />',
        `<link rel="canonical" href="${route.canonical}" />`,
      )
      .replace(
        '<meta property="og:url" content="https://takosumi.com/" />',
        `<meta property="og:url" content="${route.canonical}" />`,
      );
  }

  if (!/<main id="main"[ >]/.test(html)) {
    throw new Error(`Prerendered page ${route.pathname} is missing its main content`);
  }
  if (
    route.pathname === "/" &&
    (!html.includes("<title>Takosumi</title>") || !html.includes("application/ld+json"))
  ) {
    throw new Error("Prerendered landing page is missing the public metadata contract");
  }

  await mkdir(new URL("./", route.outputFile), { recursive: true });
  await writeFile(route.outputFile, html);
  assertHydrationArtifact(await readFile(route.outputFile, "utf8"));
}
