import * as fsPromises from 'node:fs/promises';
import * as pathUtil from 'node:path';
import * as childProcess from 'node:child_process';

/** @type {string} */
const GH_TOKEN = process.env.GH_TOKEN;
if (!GH_TOKEN) {
    throw new Error('GH_TOKEN environment variable not set.');
}

const githubHeaders = {
    'Accept': 'application/vnd.github+json',
    'Authorization': `Bearer ${GH_TOKEN}`,
    'X-GitHub-Api-Version': '2022-11-28'
};

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * @returns {string} Name of tag for current commit
 */
const getMostRecentTag = () => {
    const gitProcess = childProcess.spawnSync('git', [
        'describe',
        '--tags',
        '--abbrev=0'
    ]);

    if (gitProcess.error) {
        throw gitProcess.error;
    }

    if (gitProcess.status !== 0) {
        throw new Error(`Git returned status ${gitProcess.status} while getting tag`);
    }

    return gitProcess.stdout.toString().trim();
};

/**
 * @typedef Release
 * @property {number} id
 * @property {string} tag_name
 */

/**
 * @param {string} owner
 * @param {string} repo
 * @returns {Promise<Array<Release>>}
 */
const getRecentReleases = async (owner, repo) => {
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/releases?per_page=10`, {
        headers: githubHeaders
    });

    if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching releases`);
    }
    return res.json();
};

/**
 * @param {string} owner
 * @param {string} repo
 * @param {string} tagName
 * @returns {Promise<object>} Newly created release
 */
const createRelease = async (owner, repo, tagName) => {
    console.log(`Release not found for tag ${tagName}. Creating it...`);
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/releases`, {
        method: 'POST',
        headers: {
            ...githubHeaders,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify({
            tag_name: tagName,
            name: tagName,
            draft: false,
            prerelease: false
        })
    });

    if (!res.ok) {
        throw new Error(`HTTP ${res.status} creating release for tag ${tagName}`);
    }
    return res.json();
};

/**
 * @param {string} owner
 * @param {string} repo
 * @param {string} tagName
 * @returns {Promise<string>} GitHub release ID
 */
const getReleaseForTag = async (owner, repo, tagName) => {
    const releases = await getRecentReleases(owner, repo);
    for (const release of releases) {
        if (release.tag_name === tagName) {
            // Re-release safety ( permanent fix for HTTP 422 ):
            // When re-tagging the same version, delete the stale release and
            // ALL its assets first, then create a fresh one below. GitHub
            // normalizes some filename variants (e.g. space vs dot) as the
            // same asset name, so per-asset delete-by-exact-name can miss them
            // and the upload returns 422 "already exists". Deleting the whole
            // release removes every asset deterministically.
            console.log(`Deleting stale release ${release.id} for ${tagName} before republishing...`);
            const del = await fetch(`https://api.github.com/repos/${owner}/${repo}/releases/${release.id}`, {
                method: 'DELETE',
                headers: githubHeaders
            });
            if (!del.ok && del.status !== 404) {
                console.warn(`Could not delete stale release ${release.id}: HTTP ${del.status}`);
            }
            break;
        }
    }

    // Create a brand new release (draft:false, no leftover assets) so uploads
    // never collide with a previous attempt.
    const release = await createRelease(owner, repo, tagName);
    return release.id;
};

/**
 * @param {string} file File name or path
 * @returns {string}
 */
const getContentType = (file) => {
    file = file.toLowerCase();
    if (file.endsWith('.exe')) return 'application/vnd.microsoft.portable-executable';
    if (file.endsWith('.dmg')) return 'application/x-apple-diskimage';
    if (file.endsWith('.deb')) return 'application/vnd.debian.binary-package';
    if (file.endsWith('.appimage')) return 'application/vnd.appimage';
    if (file.endsWith('.tar.gz')) return 'application/gzip';
    if (file.endsWith('.appx')) return 'application/vnd.ms-appx';
    return 'application/octet-stream';
};

/**
 * @typedef Asset
 * @property {number} id
 */

/**
 * @param {string} owner
 * @param {string} repo
 * @param {number} releaseId
 * @param {string} file Absolute path. Will be uploaded with same file name.
 * @returns {Promise<Asset>}
 */
/**
 * Delete any existing asset of the given release whose name matches `fileName`.
 * This makes re-running the release upload idempotent (e.g. after re-tagging
 * the same version): GitHub rejects uploads of an asset name that already
 * exists, so we remove the stale one first.
 *
 * @param {string} owner
 * @param {string} repo
 * @param {number} releaseId
 * @param {string} fileName
 * @returns {Promise<void>}
 */
const deleteExistingAsset = async (owner, repo, releaseId, fileName) => {
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/releases/${releaseId}/assets`, {
        headers: githubHeaders
    });
    if (!res.ok) {
        console.warn(`Could not list assets for release ${releaseId}: HTTP ${res.status}`);
        return;
    }
    const assets = await res.json();
    for (const asset of assets) {
        if (asset.name === fileName) {
            console.log(`Deleting existing asset ${asset.name} (id ${asset.id})`);
            const del = await fetch(`https://api.github.com/repos/${owner}/${repo}/releases/assets/${asset.id}`, {
                method: 'DELETE',
                headers: githubHeaders
            });
            if (!del.ok) {
                console.warn(`Failed to delete asset ${asset.id}: HTTP ${del.status}`);
            }
        }
    }
};

const tryUploadAsset = async (owner, repo, releaseId, fileName, fileType, fileData) => {
    const res = await fetch(`https://uploads.github.com/repos/${owner}/${repo}/releases/${releaseId}/assets?name=${encodeURIComponent(fileName)}`, {
        method: 'POST',
        headers: {
            ...githubHeaders,
            'Content-Length': fileData.byteLength,
            'Content-Type': fileType
        },
        body: fileData
    });
    return res;
};

const uploadReleaseAsset = async (owner, repo, releaseId, file) => {
    const fileName = pathUtil.basename(file);
    const fileType = getContentType(fileName);
    const fileData = await fsPromises.readFile(file);

    // Re-release safety: drop any stale asset with the same name first.
    await deleteExistingAsset(owner, repo, releaseId, fileName);

    let res = await tryUploadAsset(owner, repo, releaseId, fileName, fileType, fileData);

    // GitHub asset deletion is eventually consistent; an immediate re-upload can
    // return 422 "already exists" even after deletion. Retry once after a short delay.
    if (!res.ok && res.status === 422) {
        console.warn(`Upload of ${fileName} returned 422, waiting and retrying after delete...`);
        await sleep(2000);
        await deleteExistingAsset(owner, repo, releaseId, fileName);
        await sleep(1000);
        res = await tryUploadAsset(owner, repo, releaseId, fileName, fileType, fileData);
    }

    if (!res.ok) {
        throw new Error(`HTTP ${res.status} uploading asset to release`);
    }
    return res.json();
};

const run = async () => {
    if (process.argv.length < 5 || process.argv.length > 6) {
        throw new Error('Usage: node scripts/upload-to-github-releases.js <owner> <repo> <glob> [excludePattern]');
    }

    const owner = process.argv[2];
    const repo = process.argv[3];
    console.log(`Repo: ${owner}/${repo}`);

    const glob = process.argv[4];
    console.log(`Glob: ${glob}`);

    const excludeRegex = process.argv[5] ? new RegExp(process.argv[5]) : null;
    if (excludeRegex) {
        console.log(`Exclude pattern: ${process.argv[5]}`);
    }

    let filesToUpload = await Array.fromAsync(fsPromises.glob(glob));
    if (excludeRegex) {
        filesToUpload = filesToUpload.filter((file) => !excludeRegex.test(pathUtil.basename(file)));
    }
    console.log(`Files to upload: ${filesToUpload.join(', ')}`);

    const tagName = getMostRecentTag();
    console.log(`Tag: ${tagName}`);

    const releaseId = await getReleaseForTag(owner, repo, tagName);
    console.log(`GitHub release: ${releaseId}`);

    for (const file of filesToUpload) {
        console.log(`Uploading ${file}`);
        const asset = await uploadReleaseAsset(owner, repo, releaseId, file);
        console.log(`Uploaded asset: ${asset.id}`);
    }

    console.log('Done.');
};

run()
    .then(() => {

    })
    .catch((err) => {
        console.error(err);
        process.exit(1);
    });
