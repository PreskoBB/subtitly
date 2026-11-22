# Code signing (Windows) with SignPath Foundation

Today `Subtitly-Setup.exe` is not code-signed. Windows SmartScreen therefore warns on the first download ("Windows
protected your PC", More info > Run anyway), and some antivirus programs are more suspicious of it. Updates are safe
anyway (every release's update feed is signed with the Subtitly release key, see `SECURITY.md`), but a signature removes
the warning and adds Windows' own check.

[SignPath Foundation](https://signpath.org) signs open-source software for free with a certificate issued to the
foundation. The private key stays in their hardware; they verify that each signed file was built by CI from the
public repository. This page is the maintainer's checklist.

## 1. Before applying (what SignPath requires, and where Subtitly stands)

From the [SignPath Foundation terms](https://signpath.org/terms) (read them in full before applying):

| Requirement | Subtitly |
|---|---|
| OSI-approved licence for all components, no commercial dual licence | MIT; third-party components are open source (`THIRD-PARTY-NOTICES.md`) |
| Binaries are an automated build of the source in the public repository; build scripts count as source | `.github/workflows/release.yml` on GitHub-hosted runners |
| The signing team develops and maintains the project and owns the repository | PreskoBB |
| Roles: Authors, Reviewers, Approvers, listed publicly with links | add the section below to the README |
| Multi-factor authentication for every team member, on GitHub and SignPath | turn on 2FA on the GitHub account (Settings > Password and authentication) |
| A "Code signing policy" on the home page and the download page, with the credit line | add the section below to the README and to presko.dev/subtitly |
| Privacy policy; data transfers disclosed, shown at install, with opt-out | `PRIVACY.md`; the first-run setup says that the app checks GitHub for updates; Settings > Updates turns it off |
| Warn before changing system configuration | the first-run setup asks before the right-click entry, VLC and start with Windows, each can be undone in Settings |
| Uninstaller for every installer | Windows Settings > Apps |
| Already released in the form to be signed, functionality documented on the download page | GitHub Releases + README |
| Each release approved manually for signing | the Approver approves each request in SignPath |
| Product name and version identical in metadata | `productName: Subtitly`, one version from `version.json` |

Text to add to the README (and the download page) once accepted:

```markdown
## Code signing policy

Free code signing provided by [SignPath.io](https://about.signpath.io), certificate by
[SignPath Foundation](https://signpath.org).

- Committers and reviewers: [members of PreskoBB/subtitly](https://github.com/PreskoBB/subtitly/graphs/contributors)
- Approvers: [PreskoBB](https://github.com/PreskoBB)

Privacy: this program connects only to the services listed in [PRIVACY.md](PRIVACY.md); it sends no telemetry.
```

## 2. Apply

1. Make the GitHub repository public and publish at least one release (they sign what is already released).
2. Turn on two-factor authentication on GitHub.
3. Apply at https://signpath.org/apply with the repository URL, a short description ("desktop app that adds existing or
   AI-made subtitles to videos; Windows NSIS installer built by GitHub Actions"), and the release page.
4. When accepted, SignPath creates an organisation and a project for you. In SignPath:
   - add the predefined trusted build system **GitHub.com** and link it to the project;
   - create an **artifact configuration** for each of the two signing steps below, and a signing policy
     (e.g. `release-signing`) with the Approver;
   - create a CI user and its **API token**, and store it in the public repository as the secret `SIGNPATH_API_TOKEN`
     (Settings > Secrets and variables > Actions). Note the organisation id and the project slug.

## 3. The workflow change

Signing changes the bytes of the installer, so the update feed (`latest.yml`: SHA-512 and size) and the blockmap must be
computed from the signed file. The programs inside the installer are signed first, then the installer is built from
them, then the installer is signed and its feed computed again. In the `windows` job of `.github/workflows/release.yml`,
replace the step "Build the one-click installer" with:

```yaml
      - name: Build the app folder (not the installer yet)
        working-directory: packages/app
        run: npx electron-builder --win --dir --publish never
      - name: Upload the programs to sign
        id: unsigned-programs
        uses: actions/upload-artifact@v4
        with:
          name: unsigned-programs
          path: |
            dist-release/win-unpacked/Subtitly.exe
            dist-release/win-unpacked/resources/elevate.exe
      - name: Sign the programs (SignPath; an Approver approves the request)
        uses: signpath/github-action-submit-signing-request@v3
        with:
          api-token: ${{ secrets.SIGNPATH_API_TOKEN }}
          organization-id: <SignPath organization id>
          project-slug: subtitly
          signing-policy-slug: release-signing
          artifact-configuration-slug: programs
          github-artifact-id: ${{ steps.unsigned-programs.outputs.artifact-id }}
          wait-for-completion: true
          output-artifact-directory: signed-programs
      - name: Put the signed programs back and build the installer from them
        working-directory: packages/app
        run: |
          cp ../../signed-programs/Subtitly.exe ../../dist-release/win-unpacked/Subtitly.exe
          cp ../../signed-programs/elevate.exe ../../dist-release/win-unpacked/resources/elevate.exe
          npx electron-builder --win --prepackaged ../../dist-release/win-unpacked --publish never
      - name: Upload the installer to sign
        id: unsigned-installer
        uses: actions/upload-artifact@v4
        with:
          name: unsigned-installer
          path: dist-release/Subtitly-Setup.exe
      - name: Sign the installer
        uses: signpath/github-action-submit-signing-request@v3
        with:
          api-token: ${{ secrets.SIGNPATH_API_TOKEN }}
          organization-id: <SignPath organization id>
          project-slug: subtitly
          signing-policy-slug: release-signing
          artifact-configuration-slug: installer
          github-artifact-id: ${{ steps.unsigned-installer.outputs.artifact-id }}
          wait-for-completion: true
          output-artifact-directory: signed-installer
      - name: The signed installer, its blockmap and its update feed
        shell: bash
        run: |
          cp signed-installer/Subtitly-Setup.exe dist-release/Subtitly-Setup.exe
          # app-builder (from electron-builder) writes the blockmap and prints the new size and SHA-512
          AB=node_modules/app-builder-bin/win/x64/app-builder.exe
          info=$("$AB" blockmap --input dist-release/Subtitly-Setup.exe --output dist-release/Subtitly-Setup.exe.blockmap)
          node -e "
            const fs=require('fs'); const i=JSON.parse(process.argv[1]); const f='dist-release/latest.yml';
            let y=fs.readFileSync(f,'utf8');
            y=y.replace(/sha512: .+/g,'sha512: '+i.sha512).replace(/size: \d+/,'size: '+i.size).replace(/blockMapSize: \d+/,'blockMapSize: '+fs.statSync('dist-release/Subtitly-Setup.exe.blockmap').size);
            fs.writeFileSync(f,y);" "$info"
          cat dist-release/latest.yml
```

The artifact configurations in SignPath: `programs` is a zip with two `<pe-file>` entries (`Subtitly.exe`,
`elevate.exe`); `installer` is a zip with one `<pe-file path="Subtitly-Setup.exe">`. Both sign with Authenticode
(SHA-256, timestamped).

Everything after it (verify-installer, upgrade and update tests, the draft release, `tools/sign-release.mjs`) stays
the same: the Ed25519 feed signature is made over the final `latest.yml`, so it covers the signed installer.

## 4. After the first signed release

electron-updater can then also check Windows' signature of every update. Add the certificate's subject name to
`packages/app/electron-builder.yml`:

```yaml
win:
  signtoolOptions:
    publisherName: ["SignPath Foundation"]
```

Use the exact name Windows shows in the signed installer's Properties > Digital Signatures. Copies built with this
setting refuse any update that is not signed by that publisher (in addition to the feed signature), so add it only once
signed releases are routine; older, unsigned copies keep updating through the feed signature and receive the setting
with their next update. `packages/app/test/installer-config.test.ts` checks today that no publisherName is set: change
that test in the same commit.
