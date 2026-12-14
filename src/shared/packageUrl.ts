/**
 * Where a package comes from, read off its URL: what packageSource.ts
 * fetches and packageMetadata.ts checks an `updateURL` against. It imports
 * neither (they import it).
 */

/** The name of a bundle's manifest file. */
export const MANIFEST_FILE = "package.json";

/** Whether a `/`-separated path is a {@link MANIFEST_FILE}, at the root or in any folder. */
export const isManifestPath = (path: string): boolean => path === MANIFEST_FILE || path.endsWith("/" + MANIFEST_FILE);

/** A place a package installs (and updates) from: what {@link parseSource} reads off its URL. */
export type PackageSource =
    | {
          /** A GitHub repository's file or folder. */
          kind: "github";
          /** The user or organization. */
          owner: string;
          /** The repository's name. */
          repo: string;
          /** The branch, tag or commit; `"HEAD"`: the default branch. */
          ref: string;
          /** The file or folder in the repository; `""`: its root. */
          path: string;
          /** Whether `path` is a folder. */
          tree: boolean;
      }
    | {
          /** A GitLab project's file or folder (gitlab.com or a self-hosted GitLab). */
          kind: "gitlab";
          /** The GitLab's origin, such as `https://gitlab.com`. */
          origin: string;
          /** The project's path: its group(s) and name. */
          project: string;
          /** The branch, tag or commit; `"HEAD"`: the default branch. */
          ref: string;
          /** The file or folder in the project; `""`: its root. */
          path: string;
          /** Whether `path` is a folder. */
          tree: boolean;
      }
    | {
          /** A GitHub gist. */
          kind: "gist";
          /** The gist's id. */
          id: string;
          /** One of its files; absent: all of them. */
          file?: string;
      }
    | {
          /** A package.json or a `.ts` file at a URL. */
          kind: "url";
          /** The file's URL, without its hash. */
          url: string;
      }
    | {
          /** A zip of the package. */
          kind: "zip";
          /** The zip's URL, without its hash. */
          url: string;
      };

/** a script's file name */
export const SCRIPT_FILE_RE = /\.tsx?$/i;

/** the source a URL names, or why it can't be one */
export function parseSource(input: string): PackageSource | string {
    let u: URL;
    try {
        u = new URL(input.trim());
    } catch {
        return "not a URL";
    }
    const seg = u.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const host = u.hostname.toLowerCase();
    if (/^(https?|file):$/.test(u.protocol) && /\.zip$/i.test(u.pathname)) {
        u.hash = "";
        return { kind: "zip", url: u.href };
    }
    if (host === "github.com" || host === "www.github.com") {
        const [owner, repo, mode, ref, ...rest] = seg;
        if (!owner || !repo) return "a GitHub URL needs the owner and repository";
        if (!mode) return { kind: "github", owner, repo: repo.replace(/\.git$/, ""), ref: "HEAD", path: "", tree: true };
        if ((mode === "blob" || mode === "raw") && ref && rest.length) return { kind: "github", owner, repo, ref, path: rest.join("/"), tree: false };
        if (mode === "tree" && ref) return { kind: "github", owner, repo, ref, path: rest.join("/"), tree: true };
        return "open a file (…/blob/…) or folder (…/tree/…) of the repository";
    }
    if (host === "raw.githubusercontent.com") {
        const [owner, repo, ...rest] = seg;
        // refs/heads/x/… and refs/tags/x/… name the ref in three segments
        const n = rest[0] === "refs" && (rest[1] === "heads" || rest[1] === "tags") ? 3 : 1;
        if (!owner || !repo || rest.length <= n) return "not a raw GitHub file URL";
        return { kind: "github", owner, repo, ref: rest.slice(0, n).join("/"), path: rest.slice(n).join("/"), tree: false };
    }
    if (host === "gist.github.com") {
        const id = seg.length >= 2 ? seg[1] : seg[0];
        if (!id || !/^[0-9a-f]+$/i.test(id)) return "not a gist URL";
        return { kind: "gist", id };
    }
    if (host === "gist.githubusercontent.com") {
        // /user/id/raw[/revision]/file
        const [, id, raw, ...rest] = seg;
        if (!id || raw !== "raw") return "not a raw gist URL";
        return { kind: "gist", id, file: rest.length ? rest[rest.length - 1] : undefined };
    }
    const dash = seg.indexOf("-");
    const isGitLabHost = host === "gitlab.com" || host === "www.gitlab.com" || /^gitlab\./i.test(host);
    if ((u.protocol === "http:" || u.protocol === "https:") && (isGitLabHost || (dash >= 2 && (seg[dash + 1] === "tree" || seg[dash + 1] === "blob" || seg[dash + 1] === "raw")))) {
        if (dash < 0) {
            if (seg.length < 2) return "a GitLab URL needs the group/owner and repository";
            const project = [...seg.slice(0, -1), seg[seg.length - 1].replace(/\.git$/, "")].join("/");
            return { kind: "gitlab", origin: u.origin, project, ref: "HEAD", path: "", tree: true };
        }
        if (dash < 2) return "a GitLab URL needs the group/owner and repository";
        const project = seg.slice(0, dash).join("/");
        const [, mode, ref, ...rest] = seg.slice(dash);
        if ((mode === "blob" || mode === "raw") && ref && rest.length) return { kind: "gitlab", origin: u.origin, project, ref, path: rest.join("/"), tree: false };
        if (mode === "tree" && ref) return { kind: "gitlab", origin: u.origin, project, ref, path: rest.join("/"), tree: true };
        return "open a file (…/-/blob/…) or folder (…/-/tree/…) of the repository";
    }
    if (u.protocol === "http:" || u.protocol === "https:" || u.protocol === "file:") {
        if (!SCRIPT_FILE_RE.test(u.pathname) && !isManifestPath(u.pathname)) return "the URL must end in package.json (a tweak's), .ts (a file of a tweak) or .zip";
        u.hash = "";
        return { kind: "url", url: u.href };
    }
    return `${u.protocol} URLs aren't supported`;
}
