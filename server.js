import http from "node:http";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DATA_DIR = resolve(__dirname, "data");
const DATA_FILE = resolve(DATA_DIR, "views.json");
const PORT = Number(process.env.PORT || 8787);

let state = {
  videos: {},
};

function emptyVideoRecord() {
  return {
    title: "",
    url: "",
    pageType: "unknown",
    updatedAt: null,
    viewers: [],
  };
}

function migrateState(parsed) {
  if (parsed && parsed.videos && typeof parsed.videos === "object") {
    return {
      videos: parsed.videos,
    };
  }

  if (parsed && Array.isArray(parsed.views)) {
    const videos = {};
    for (const [index, view] of parsed.views.entries()) {
      const videoId = typeof view.videoId === "string" ? view.videoId.trim() : "";
      if (!videoId) {
        continue;
      }
      if (!videos[videoId]) {
        videos[videoId] = emptyVideoRecord();
      }
      videos[videoId].viewers.push({
        userId: typeof view.clientId === "string" && view.clientId ? view.clientId : `legacy-${index}`,
        displayName: "Anonymous viewer",
        avatarUrl: "",
        email: "",
        watchedAt: typeof view.watchedAt === "string" ? view.watchedAt : new Date().toISOString(),
        firstSeenAt: typeof view.watchedAt === "string" ? view.watchedAt : new Date().toISOString(),
        pageType: typeof view.pageType === "string" ? view.pageType : "unknown",
      });
      videos[videoId].updatedAt = typeof view.watchedAt === "string" ? view.watchedAt : new Date().toISOString();
      videos[videoId].title = typeof view.title === "string" ? view.title : videos[videoId].title;
      videos[videoId].url = typeof view.url === "string" ? view.url : videos[videoId].url;
      videos[videoId].pageType = typeof view.pageType === "string" ? view.pageType : videos[videoId].pageType;
    }
    return { videos };
  }

  return { videos: {} };
}

async function ensureDataFile() {
  await mkdir(DATA_DIR, { recursive: true });
  try {
    const raw = await readFile(DATA_FILE, "utf8");
    state = migrateState(JSON.parse(raw));
  } catch (error) {
    if (error && error.code !== "ENOENT") {
      throw error;
    }
    await persist();
  }
}

async function persist() {
  await writeFile(DATA_FILE, JSON.stringify(state, null, 2) + "\n", "utf8");
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    ...extraHeaders,
  });
  res.end(JSON.stringify(payload));
}

function sendNoContent(res, extraHeaders = {}) {
  res.writeHead(204, {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    ...extraHeaders,
  });
  res.end();
}

function readBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 1_000_000) {
        rejectBody(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => resolveBody(body));
    req.on("error", rejectBody);
  });
}

function normalizeVideoId(input) {
  return typeof input === "string" ? input.trim() : "";
}

function getBearerToken(req) {
  const header = req.headers.authorization || "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : "";
}

async function verifyGoogleProfile(accessToken) {
  const response = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
    },
  });

  if (!response.ok) {
    throw new Error("Google authentication failed");
  }

  const data = await response.json();
  if (!data || !data.id) {
    throw new Error("Google profile is incomplete");
  }

  return {
    userId: String(data.id),
    displayName: typeof data.name === "string" && data.name.trim() ? data.name.trim() : (typeof data.email === "string" ? data.email : "Google user"),
    avatarUrl: typeof data.picture === "string" ? data.picture : "",
    email: typeof data.email === "string" ? data.email : "",
  };
}

function getVideoRecord(videoId) {
  if (!state.videos[videoId]) {
    state.videos[videoId] = emptyVideoRecord();
  }
  return state.videos[videoId];
}

function normalizeViewer(viewer) {
  return {
    userId: viewer.userId,
    displayName: viewer.displayName,
    avatarUrl: viewer.avatarUrl,
    watchedAt: viewer.watchedAt,
    firstSeenAt: viewer.firstSeenAt,
    pageType: viewer.pageType || "unknown",
  };
}

function buildStatus(videoId, currentUserId) {
  const record = state.videos[videoId];
  const viewers = record ? [...record.viewers] : [];
  const firstViewer = viewers[0] ? normalizeViewer(viewers[0]) : null;
  const normalizedViewers = viewers.map(normalizeViewer);
  const currentUserWatched = currentUserId
    ? normalizedViewers.some((viewer) => viewer.userId === currentUserId)
    : false;

  return {
    ok: true,
    videoId,
    title: record?.title || "",
    url: record?.url || "",
    pageType: record?.pageType || "unknown",
    updatedAt: record?.updatedAt || null,
    uniqueViewers: normalizedViewers.length,
    othersCount: Math.max(0, normalizedViewers.length - 1),
    currentUserWatched,
    firstViewer,
    viewers: normalizedViewers,
  };
}

async function authenticateRequest(req) {
  const accessToken = getBearerToken(req);
  if (!accessToken) {
    const error = new Error("Missing Authorization bearer token");
    error.statusCode = 401;
    throw error;
  }
  return verifyGoogleProfile(accessToken);
}

async function handleWatch(req, res) {
  try {
    const raw = await readBody(req);
    let payload;
    try {
      payload = JSON.parse(raw || "{}");
    } catch {
      sendJson(res, 400, { error: "Invalid JSON" });
      return;
    }

    const videoId = normalizeVideoId(payload.videoId);
    if (!videoId) {
      sendJson(res, 400, { error: "videoId is required" });
      return;
    }

    const profile = await authenticateRequest(req);
    const record = getVideoRecord(videoId);
    const now = typeof payload.watchedAt === "string" ? payload.watchedAt : new Date().toISOString();

    const existing = record.viewers.find((viewer) => viewer.userId === profile.userId);
    if (existing) {
      existing.displayName = profile.displayName;
      existing.avatarUrl = profile.avatarUrl;
      existing.watchedAt = now;
      existing.pageType = typeof payload.pageType === "string" ? payload.pageType : existing.pageType;
    } else {
      record.viewers.push({
        userId: profile.userId,
        displayName: profile.displayName,
        avatarUrl: profile.avatarUrl,
        email: profile.email,
        watchedAt: now,
        firstSeenAt: now,
        pageType: typeof payload.pageType === "string" ? payload.pageType : "unknown",
      });
    }

    record.title = typeof payload.title === "string" ? payload.title : record.title;
    record.url = typeof payload.url === "string" ? payload.url : record.url;
    record.pageType = typeof payload.pageType === "string" ? payload.pageType : record.pageType;
    record.updatedAt = now;

    await persist();

    sendJson(res, 200, {
      ok: true,
      ...buildStatus(videoId, profile.userId),
    });
  } catch (error) {
    sendJson(res, error.statusCode || 500, {
      error: error.message || "Internal server error",
    });
  }
}

async function handleStatus(req, res, url) {
  try {
    const videoId = normalizeVideoId(url.searchParams.get("videoId"));
    if (!videoId) {
      sendJson(res, 400, { error: "videoId is required" });
      return;
    }

    const profile = await authenticateRequest(req);
    sendJson(res, 200, buildStatus(videoId, profile.userId));
  } catch (error) {
    sendJson(res, error.statusCode || 401, {
      error: error.message || "Unauthorized",
    });
  }
}

async function main() {
  await ensureDataFile();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

    if (req.method === "OPTIONS") {
      sendNoContent(res);
      return;
    }

    if (req.method === "GET" && url.pathname === "/health") {
      sendJson(res, 200, { ok: true, service: "videl-api" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/v1/status") {
      await handleStatus(req, res, url);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/v1/watch") {
      await handleWatch(req, res);
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });

  server.listen(PORT, () => {
    process.stdout.write(`Videl API running on http://localhost:${PORT}\n`);
  });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
