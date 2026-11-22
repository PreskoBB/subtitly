/**
 * yt-dlp's release signing key, pinned. A checksum alone proves only that a download matches the list next to it on the
 * same release; anyone who could write to that release could change both. So the list (SHA2-256SUMS) must also carry a
 * valid OpenPGP signature (SHA2-256SUMS.sig) made by yt-dlp's own key, which lives here, in our source, not on the release.
 *
 * Where the key comes from (fetched 2026-11-20): https://github.com/yt-dlp/yt-dlp/blob/master/public.key (1676 bytes; the
 * file has not changed since it was added in commit 12647e03d4 on 2023-03-03, "[build] Sign SHA files and release public
 * key"). yt-dlp's README links that file but prints no fingerprint, so it was cross-checked instead: the same fingerprint
 * is served by keys.openpgp.org (/vks/v1/by-fingerprint/AC0CBBE6...7581), and the SHA2-256SUMS.sig of the releases
 * 2023.12.30 and 2026.10.26 verify with it.
 *   Fingerprint AC0C BBE6 848D 6A87 3464  AF4E 57CF 6593 3B5A 7581, "Simon Sawicki (yt-dlp signing key)", RSA 4096, 2023-02-26.
 * If yt-dlp ever rotates its key, updates stop being accepted (the shipped copy keeps working) until this constant is
 * updated in a new Subtitly release.
 */
import * as openpgp from "openpgp";

export const YTDLP_KEY_FINGERPRINT = "AC0CBBE6848D6A873464AF4E57CF65933B5A7581";

export const YTDLP_PUBLIC_KEY = [
  "-----BEGIN PGP PUBLIC KEY BLOCK-----",
  "",
  "mQINBGP78C4BEAD0rF9zjGPAt0thlt5C1ebzccAVX7Nb1v+eqQjk+WEZdTETVCg3",
  "WAM5ngArlHdm/fZqzUgO+pAYrB60GKeg7ffUDf+S0XFKEZdeRLYeAaqqKhSibVal",
  "DjvOBOztu3W607HLETQAqA7wTPuIt2WqmpL60NIcyr27LxqmgdN3mNvZ2iLO+bP0",
  "nKR/C+PgE9H4ytywDa12zMx6PmZCnVOOOu6XZEFmdUxxdQ9fFDqd9LcBKY2LDOcS",
  "Yo1saY0YWiZWHtzVoZu1kOzjnS5Fjq/yBHJLImDH7pNxHm7s/PnaurpmQFtDFruk",
  "t+2lhDnpKUmGr/I/3IHqH/X+9nPoS4uiqQ5HpblB8BK+4WfpaiEg75LnvuOPfZIP",
  "KYyXa/0A7QojMwgOrD88ozT+VCkKkkJ+ijXZ7gHNjmcBaUdKK7fDIEOYI63Lyc6Q",
  "WkGQTigFffSUXWHDCO9aXNhP3ejqFWgGMtCUsrbkcJkWuWY7q5ARy/05HbSM3K4D",
  "U9eqtnxmiV1WQ8nXuI9JgJQRvh5PTkny5LtxqzcmqvWO9TjHBbrs14BPEO9fcXxK",
  "L/CFBbzXDSvvAgArdqqlMoncQ/yicTlfL6qzJ8EKFiqW14QMTdAn6SuuZTodXCTi",
  "InwoT7WjjuFPKKdvfH1GP4bnqdzTnzLxCSDIEtfyfPsIX+9GI7Jkk/zZjQARAQAB",
  "tDdTaW1vbiBTYXdpY2tpICh5dC1kbHAgc2lnbmluZyBrZXkpIDxjb250YWN0QGdy",
  "dWI0ay54eXo+iQJOBBMBCgA4FiEErAy75oSNaoc0ZK9OV89lkztadYEFAmP78C4C",
  "GwMFCwkIBwIGFQoJCAsCBBYCAwECHgECF4AACgkQV89lkztadYEVqQ//cW7TxhXg",
  "7Xbh2EZQzXml0egn6j8QaV9KzGragMiShrlvTO2zXfLXqyizrFP4AspgjSn/4NrI",
  "8mluom+Yi+qr7DXT4BjQqIM9y3AjwZPdywe912Lxcw52NNoPZCm24I9T7ySc8lmR",
  "FQvZC0w4H/VTNj/2lgJ1dwMflpwvNRiWa5YzcFGlCUeDIPskLx9++AJE+xwU3LYm",
  "jQQsPBqpHHiTBEJzMLl+rfd9Fg4N+QNzpFkTDW3EPerLuvJniSBBwZthqxeAtw4M",
  "UiAXh6JvCc2hJkKCoygRfM281MeolvmsGNyQm+axlB0vyldiPP6BnaRgZlx+l6MU",
  "cPqgHblb7RW5j9lfr6OYL7SceBIHNv0CFrt1OnkGo/tVMwcs8LH3Ae4a7UJlIceL",
  "V54aRxSsZU7w4iX+PB79BWkEsQzwKrUuJVOeL4UDwWajp75OFaUqbS/slDDVXvK5",
  "OIeuth3mA/adjdvgjPxhRQjA3l69rRWIJDrqBSHldmRsnX6cvXTDy8wSXZgy51lP",
  "m4IVLHnCy9m4SaGGoAsfTZS0cC9FgjUIyTyrq9M67wOMpUxnuB0aRZgJE1DsI23E",
  "qdvcSNVlO+39xM/KPWUEh6b83wMn88QeW+DCVGWACQq5N3YdPnAJa50617fGbY6I",
  "gXIoRHXkDqe23PZ/jURYCv0sjVtjPoVC+bg=",
  "=bJkn",
  "-----END PGP PUBLIC KEY BLOCK-----",
].join("\n");

/** Checks a detached OpenPGP signature (binary or ASCII-armoured) over the exact bytes of a checksum list. */
export type SumsVerifier = (sums: Uint8Array, signature: Uint8Array) => Promise<boolean>;

/** A verifier for one pinned key; the key must have exactly the fingerprint given (a wrong constant fails closed). */
export function sumsVerifier(armoredKey: string, fingerprint: string): SumsVerifier {
  let key: Promise<openpgp.PublicKey> | undefined;
  return async (sums, signature) => {
    try {
      key ??= openpgp.readKey({ armoredKey }).then((k) => {
        if (k.getFingerprint().toUpperCase() !== fingerprint.toUpperCase()) throw new Error("pinned key has the wrong fingerprint");
        return k;
      });
      const verificationKeys = await key;
      const armored = Buffer.from(signature.subarray(0, 40)).toString("latin1").includes("-----BEGIN PGP SIGNATURE-----");
      const sig = armored ? await openpgp.readSignature({ armoredSignature: Buffer.from(signature).toString("utf8") }) : await openpgp.readSignature({ binarySignature: signature });
      const message = await openpgp.createMessage({ binary: sums });
      const result = await openpgp.verify({ message, signature: sig, verificationKeys, expectSigned: true, format: "binary" });
      // expectSigned: verify() throws unless a signature by one of the keys checks out; check every one it returns anyway
      for (const s of result.signatures) await s.verified;
      return result.signatures.length > 0;
    } catch {
      return false;
    }
  };
}

/** SHA2-256SUMS of a yt-dlp release, signed by yt-dlp's key? */
export const verifyYtdlpSums: SumsVerifier = sumsVerifier(YTDLP_PUBLIC_KEY, YTDLP_KEY_FINGERPRINT);
