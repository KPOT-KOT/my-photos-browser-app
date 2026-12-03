import fs from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import ExifReader from "exifreader";
import heicConvert from "heic-convert";

const require = createRequire(import.meta.url);
const geocoder = require("local-reverse-geocoder");

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DEFAULT_EXTENSIONS = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".webp",
  ".bmp",
  ".tiff",
  ".heic",
  ".heif",
]);

const MIME_TYPES = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".tiff": "image/tiff",
};

const geocodeCache = new Map();

async function loadConfig(configPath) {
  const raw = await fs.readFile(configPath, "utf8");
  const parsed = JSON.parse(raw);

  if (!Array.isArray(parsed.folders) || parsed.folders.length === 0) {
    throw new Error("Config must contain a non-empty 'folders' array.");
  }

  const extensions =
    Array.isArray(parsed.extensions) && parsed.extensions.length > 0
      ? new Set(
          parsed.extensions.map((ext) => {
            const lower = ext.toLowerCase();
            return lower.startsWith(".") ? lower : `.${lower}`;
          })
        )
      : DEFAULT_EXTENSIONS;

  const port = Number(parsed.port);
  const slideshowIntervalMs = Number(parsed.slideshowIntervalMs);
  const rawCacheDir =
    typeof parsed.geocoderCacheDir === "string" && parsed.geocoderCacheDir.trim()
      ? parsed.geocoderCacheDir.trim()
      : "./data/geonames";

  return {
    folders: parsed.folders,
    recursive: parsed.recursive === undefined ? true : Boolean(parsed.recursive),
    extensions,
    port: Number.isInteger(port) && port > 0 ? port : 3000,
    slideshowIntervalMs:
      Number.isFinite(slideshowIntervalMs) && slideshowIntervalMs >= 500
        ? slideshowIntervalMs
        : 5000,
    geocoderCacheDir: path.resolve(path.dirname(configPath), rawCacheDir),
  };
}

function initGeocoder(dumpDirectory) {
  return new Promise((resolve, reject) => {
    geocoder.init(
      {
        dumpDirectory,
        citiesFileOverride: "cities1000",
        load: {
          admin1: true,
          admin2: false,
          admin3And4: false,
          alternateNames: false,
        },
      },
      (err) => {
        if (err) return reject(err);
        resolve();
      }
    );
  });
}

function reverseGeocode(latitude, longitude) {
  const cacheKey = `${latitude.toFixed(3)},${longitude.toFixed(3)}`;
  if (geocodeCache.has(cacheKey)) {
    return Promise.resolve(geocodeCache.get(cacheKey));
  }

  return new Promise((resolve) => {
    geocoder.lookUp({ latitude, longitude }, 1, (err, results) => {
      if (err) {
        console.warn(`Reverse geocode lookup error: ${err.message}`);
        geocodeCache.set(cacheKey, null);
        return resolve(null);
      }

      const match = results?.[0]?.[0];
      if (!match) {
        geocodeCache.set(cacheKey, null);
        return resolve(null);
      }

      const city = match.name || null;
      const region = match.admin1Code?.name || null;
      const countryCode = match.countryCode || null;
      const parts = [city, region, countryCode].filter(Boolean);
      const formatted = parts.length > 0 ? parts.join(", ") : null;

      geocodeCache.set(cacheKey, formatted);
      resolve(formatted);
    });
  });
}

function parseExifDate(rawDate) {
  if (!rawDate || typeof rawDate !== "string") return null;
  const normalized = rawDate
    .trim()
    .replace(/^(\d{4}):(\d{2}):(\d{2})/, "$1-$2-$3");
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) return rawDate;
  return parsed.toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

async function extractPhotoMetadata(filePath) {
  try {
    const tags = await ExifReader.load(filePath, { expanded: true });
    const exif = tags?.exif || {};
    const gps = tags?.gps || {};

    const rawDate =
      exif.DateTimeOriginal?.description ||
      exif.CreateDate?.description ||
      exif.DateTime?.description ||
      null;

    const latitude =
      typeof gps.Latitude === "number" && Number.isFinite(gps.Latitude)
        ? Number(gps.Latitude.toFixed(6))
        : null;
    const longitude =
      typeof gps.Longitude === "number" && Number.isFinite(gps.Longitude)
        ? Number(gps.Longitude.toFixed(6))
        : null;

    const placeName =
      latitude !== null && longitude !== null
        ? await reverseGeocode(latitude, longitude)
        : null;

    return {
      dateTaken: parseExifDate(rawDate),
      latitude,
      longitude,
      placeName,
    };
  } catch (err) {
    console.warn(`Could not read EXIF metadata for "${filePath}": ${err.message}`);
    return {
      dateTaken: null,
      latitude: null,
      longitude: null,
      placeName: null,
    };
  }
}

function isPathInside(targetPath, rootPath) {
  const rel = path.relative(rootPath, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function listDirectoryEntries(dirPath, extensions) {
  const entries = await fs.readdir(dirPath, { withFileTypes: true });
  const directories = [];
  let photoCount = 0;

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const fullPath = path.join(dirPath, entry.name);

    if (entry.isDirectory()) {
      directories.push({
        name: entry.name,
        fullPath,
      });
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (extensions.has(ext)) {
        photoCount += 1;
      }
    }
  }

  directories.sort((a, b) => a.name.localeCompare(b.name));
  return { directories, photoCount };
}

async function collectPhotos(dirPath, extensions, recursive, results = []) {
  let entries;
  try {
    entries = await fs.readdir(dirPath, { withFileTypes: true });
  } catch (err) {
    console.warn(`Skipping unreadable folder "${dirPath}": ${err.message}`);
    return results;
  }

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const fullPath = path.join(dirPath, entry.name);

    if (entry.isDirectory()) {
      if (recursive) {
        await collectPhotos(fullPath, extensions, recursive, results);
      }
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (extensions.has(ext)) {
        results.push({
          filePath: fullPath,
          name: entry.name,
          ext,
        });
      }
    }
  }

  return results;
}

const configArg = process.argv[2] || path.join(__dirname, "config.json");
const configPath = path.resolve(configArg);
const config = await loadConfig(configPath);

await fs.mkdir(config.geocoderCacheDir, { recursive: true });
await initGeocoder(config.geocoderCacheDir);

const roots = config.folders.map((configuredPath, index) => {
  const resolvedPath = path.resolve(path.dirname(configPath), configuredPath);
  return {
    id: index,
    label: configuredPath,
    resolvedPath,
  };
});

// Stores active indexed sessions keyed by sessionId: { folderPath, folderName, photos }
const sessions = new Map();
let nextSessionId = 1;

const app = express();
app.use(express.json());
app.set("view engine", "ejs");
app.set("views", path.join(__dirname, "views"));

app.get("/", (_req, res) => {
  res.render("index", {
    totalRoots: roots.length,
    slideshowIntervalMs: config.slideshowIntervalMs,
  });
});

app.get("/api/roots", (_req, res) => {
  res.json({ roots });
});

app.get("/api/browse", async (req, res, next) => {
  try {
    const rootId = Number(req.query.rootId);
    const root = roots.find((r) => r.id === rootId);
    if (!root) {
      return res.status(400).json({ error: "Valid rootId is required" });
    }

    const requestedDir = req.query.dir
      ? path.resolve(root.resolvedPath, String(req.query.dir))
      : root.resolvedPath;

    if (!isPathInside(requestedDir, root.resolvedPath)) {
      return res
        .status(403)
        .json({ error: "Access outside configured root is denied" });
    }

    const { directories, photoCount } = await listDirectoryEntries(
      requestedDir,
      config.extensions
    );

    const parentDir =
      requestedDir === root.resolvedPath ? null : path.dirname(requestedDir);

    return res.json({
      rootId: root.id,
      rootLabel: root.label,
      rootPath: root.resolvedPath,
      currentPath: requestedDir,
      parentPath: parentDir,
      directPhotoCount: photoCount,
      directories,
    });
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") {
      return res.status(404).json({ error: "Folder not found" });
    }
    return next(err);
  }
});

app.post("/api/index", async (req, res, next) => {
  try {
    const rootId = Number(req.body?.rootId);
    const targetDirRaw = req.body?.dir;
    const root = roots.find((r) => r.id === rootId);

    if (!root || !targetDirRaw) {
      return res.status(400).json({ error: "rootId and dir are required" });
    }

    const targetDir = path.resolve(String(targetDirRaw));
    if (!isPathInside(targetDir, root.resolvedPath)) {
      return res
        .status(403)
        .json({ error: "Target folder must be inside configured root" });
    }

    const indexedPhotos = [];
    await collectPhotos(
      targetDir,
      config.extensions,
      config.recursive,
      indexedPhotos
    );

    const sessionId = String(nextSessionId++);
    sessions.set(sessionId, {
      folderPath: targetDir,
      folderName: path.basename(targetDir) || targetDir,
      photos: indexedPhotos,
    });

    return res.json({
      sessionId,
      folderName: path.basename(targetDir) || targetDir,
      folderPath: targetDir,
      total: indexedPhotos.length,
      ids: indexedPhotos.map((_, idx) => idx),
    });
  } catch (err) {
    return next(err);
  }
});

function isSafariBrowser(req) {
  const ua = String(req.get("user-agent") || "");
  // Safari includes "Safari/" and "Version/" (or mobile Safari includes "Mobile/")
  // and does NOT include Chrome, Chromium, CriOS, Edg, FxiOS, Firefox, or OPR.
  const hasSafariToken = /\bSafari\/\d+/i.test(ua) && !/(Chrome|Chromium|CriOS|Edg|FxiOS|Firefox|OPR|OPT)\b/i.test(ua);
  return hasSafariToken;
}

app.get("/api/photo/:sessionId/:photoIndex", async (req, res, next) => {
  try {
    const session = sessions.get(req.params.sessionId);
    if (!session) {
      return res.status(404).send("Session not found");
    }

    const photoIndex = Number(req.params.photoIndex);
    if (
      !Number.isInteger(photoIndex) ||
      photoIndex < 0 ||
      photoIndex >= session.photos.length
    ) {
      return res.status(404).send("Photo not found");
    }

    const photo = session.photos[photoIndex];
    const meta = await extractPhotoMetadata(photo.filePath);

    res.setHeader("X-Photo-Name", encodeURIComponent(photo.name));
    res.setHeader("X-Photo-Meta", encodeURIComponent(JSON.stringify(meta)));

    if ((photo.ext === ".heic" || photo.ext === ".heif") && !isSafariBrowser(req)) {
      const inputBuffer = await fs.readFile(photo.filePath);
      const jpegBuffer = await heicConvert({
        buffer: inputBuffer,
        format: "JPEG",
        quality: 0.9,
      });
      if (res.writableEnded) return;
      res.type("image/jpeg");
      return res.send(Buffer.from(jpegBuffer));
    }


    const mime = MIME_TYPES[photo.ext] || "application/octet-stream";
    res.type(mime);
    return res.sendFile(photo.filePath, (sendErr) => {
      if (sendErr && !res.headersSent) {
        next(sendErr);
      }
    });
  } catch (err) {
    return next(err);
  }
});

app.use((err, _req, res, _next) => {
  console.error("Server error:", err);
  if (!res.headersSent) {
    res.status(500).send("Internal server error");
  }
});

app.listen(config.port, () => {
  console.log(
    `Random Photo Viewer running at http://localhost:${config.port} (${roots.length} root folders configured; lazy indexing enabled)`
  );
});