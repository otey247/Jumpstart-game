import { existsSync } from "node:fs";
import { extname, join, relative, sep } from "node:path";
import fastifyStatic from "@fastify/static";
import type { FastifyInstance, FastifyReply } from "fastify";
import { errorBody } from "./errors.ts";
import { isApiPath, pathOf } from "./security.ts";

/** Vite writes content-hashed files to this folder of the build, and only those. */
const HASHED_DIR = "assets";
const IMMUTABLE = "public, max-age=31536000, immutable";
/** Everything else, including index.html, sw.js, and manifest.webmanifest, is revalidated on every use. */
const REVALIDATE = "no-cache";

/** Paths the server owns: never answered with the app shell. */
const isServerPath = (path: string): boolean =>
  isApiPath(path) ||
  path === "/collab" ||
  path.startsWith("/collab/") ||
  path === "/healthz" ||
  path === "/readyz" ||
  path === "/servingz";

const notFoundBody = () => errorBody("not_found", "There is nothing at this address.");

/**
 * Serves the built web app from `webDist`, compressed for browsers that accept it, and answers unknown paths: the
 * app shell for client routes, JSON 404s for everything else. Without a build (API-only development, tests), app
 * routes answer 404 and a warning says why.
 */
export async function installWebApp(app: FastifyInstance, webDist: string): Promise<void> {
  const hasBuild = existsSync(join(webDist, "index.html"));
  if (!hasBuild) {
    app.log.warn({ webDist }, "No web app build found, so app pages answer 404. Build apps/web or set WEB_DIST.");
  } else {
    await app.register(fastifyStatic, {
      root: webDist,
      wildcard: true,
      index: "index.html",
      // Cache-Control comes from setHeaders below; send's default would cache index.html.
      cacheControl: false,
      // The build leaves a Brotli and a gzip copy beside each text file (scripts/compress-web.mjs). A browser that
      // accepts one gets it, for a file and for the app shell alike, the file as it is otherwise; either way the
      // answer says it varies by Accept-Encoding. A build without copies is served as it is.
      preCompressed: true,
      dotfiles: "ignore",
      allowedPath: (path) => !isServerPath(path),
      setHeaders: (reply, filePath) => {
        const inHashedDir = relative(webDist, filePath).split(sep)[0] === HASHED_DIR;
        reply.header("cache-control", inHashedDir ? IMMUTABLE : REVALIDATE);
      },
    });
  }

  const sendShell = (reply: FastifyReply) =>
    reply.code(200).header("cache-control", REVALIDATE).type("text/html; charset=utf-8").sendFile("index.html");

  app.setNotFoundHandler(async (request, reply) => {
    const path = pathOf(request.url);
    // Client routes (paths without a file extension) get the app shell; a missing asset stays a 404.
    const isClientRoute =
      (request.method === "GET" || request.method === "HEAD") && !isServerPath(path) && extname(path) === "";
    if (hasBuild && isClientRoute) return sendShell(reply);
    return reply.code(404).send(notFoundBody());
  });
}
