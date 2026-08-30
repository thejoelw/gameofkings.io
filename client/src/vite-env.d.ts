/// <reference types="vite/client" />

/**
 * Build-time configuration.
 *
 * Only `VITE_`-prefixed variables reach the bundle, and everything that does is public —
 * it is compiled into JavaScript any visitor can read. Nothing secret goes here.
 */
interface ImportMetaEnv {
  /**
   * Origin of the game server, when it is not the origin serving this page.
   *
   * Unset is the right answer whenever one host serves both, which is the case behind
   * Caddy and in `vite dev` (where the dev server proxies `/ws` onward). Set it when the
   * client is hosted separately — on Cloudflare Pages, say — to something like
   * `https://api.gameofkings.io`. An origin, not a path: `/ws` is appended.
   */
  readonly VITE_GOK_SERVER?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
