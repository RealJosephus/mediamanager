# Native release sources and build materials

The [source offer](source-offer.json) indexes the source catalogs and original build logs for the
native dependencies shipped on Linux x64 glibc, Windows x64 and macOS arm64. Start with the guide for
the package and target you are changing. Its catalog identifies the original download, archive
members, checksums and notice files.

## Sharp and libvips

The delivery uses Sharp 0.35.5 and libvips 8.18.7. The
[current source catalog](sharp-0.35.5/catalog.json) binds the three delivered
platform distributions to their exact constituent versions, original build
recipes and logs, and the changed upstream source archives. Both librsvg Cargo
locks are supplied with matching registry archives. The Windows recipe directory
includes the exact MXE packaging input and the publisher's matching notices.
Follow the component versions in this catalog when modifying the delivery.

The reference source offer also preserves the Linux Sharp build log and the three sharp-libvips job logs. The
Windows job packaged a prebuilt MXE asset. The [producer recipes and patches](recipe-fragments.json)
identify the exact Sharp, sharp-libvips and Windows MXE sources and any missing historical downloads.
The [native package catalog](native-packages.json) associates the installed npm packages’
`versions.json` declarations with their component sources and notices.

| To change | Source and build instructions |
| --- | --- |
| FriBidi, GLib, libexif, libheif, librsvg, libvips, Pango or Cairo | The [eight original source archives](native-full-sources/SOURCE-ACCESS.md) include extracted notices and instructions for applying the platform’s patches and in-place edits in a working copy. The [source catalog](native-full-sources.json) locates each change in the producer recipe. |
| GLib’s POSIX GVDB fallback | Unpack the [pinned GNOME source](native-fallback-sources/gvdb) into `subprojects/gvdb` in the GLib working copy. The POSIX recipe forces that fallback. Its `COPYING` and LGPL text accompany the archive. |
| proxy-libintl 0.5 | The [source, archive and LGPL 2-or-later notice](sharp-native-components/proxy-libintl) cover the `STUB_ONLY` configuration. The POSIX recipe selects it on Darwin and musl. The Windows MXE recipe selects the same archive. Linux glibc supplies the interface through libc. |
| Other POSIX native libraries | Follow the [Linux glibc and macOS source guide](native-aggregate-sources/SOURCE-ACCESS.md) for the selected codecs, font and system libraries, their notices, and the Ultra HDR patch and inline CMake edit. The historical response from the mutable Ultra HDR patch URL is unavailable. |
| Windows native libraries | Follow the [Windows MXE source guide](windows-native-aggregate-sources/SOURCE-ACCESS.md) for the `x86_64-w64-mingw32.static` dependency selection. Rebuild the shared `libvips-42.dll` with the modified constituent and relink the Sharp binding if its interface changes. The packaging recipe removes `libvips-cpp-42.dll`. The guide identifies the current MXE base separately from the historical producer. |

**librsvg Rust sources.** The
[historical Linux and macOS compile records](rsvg-cargo-sources/SOURCE-ACCESS.md) identify registry
crates observed inside the library build. The producer’s post-edit lock was not recovered. For a
build today, use the [POSIX effective locks](rsvg-posix-sources/SOURCE-ACCESS.md) or the
[Windows gnullvm patch and effective lock](rsvg-windows-sources/SOURCE-ACCESS.md). Both guides map
the selected registry crates to complete published archives. The
[Rust notice records](rsvg-original-notices/SOURCE-ACCESS.md) locate the `mutants` MIT notice, the
`selectors` MPL headers and the tagged source evidence for four older packages whose archives omit
named notices and VCS metadata.

**Original notices.** The [Expat 2.8.3](sharp-native-notices/components/expat/expat/COPYING),
[cgif 0.5.3](sharp-native-notices/components/cgif/LICENSE) and
[Little CMS 2.19.1](sharp-native-notices/components/lcms/LICENSE) MIT notices are tied to the
[platform version declarations](sharp-native-notices/platforms). Cairo 1.18.4 offers LGPL 2.1 or MPL
1.1 for `src`, points to individual file notices and gives separate guidance for `test`, `util` and
`perf`. The Sharp/libvips publisher lists Cairo under MPL 2.0. Consult the
[Cairo upstream declaration](sharp-native-components/cairo/COPYING), the
[publisher’s table](../license-materials/sharp-libvips-THIRD-PARTY-NOTICES.md) and the
[Mozilla MPL 2.0 text](sharp-native-components/cairo/MPL-2.0.txt).

## Koffi 3.3.3

The [locked npm source archive](npm/koffi/koffi-3.3.3.tgz) contains Koffi’s FFI C++, ABI assembly,
CMake files, `cnoke.cjs` and bundled Node headers. To build a modified copy with a compatible CMake
toolchain, unpack it, edit the source, and run the following command from the extracted `package`
directory.

```sh
node cnoke.cjs build -P . -D src/koffi --release
```

Load `build/koffi/<toolchain>/koffi.node` directly in Node to check the built module. The package
loader tries an installed optional platform package first. The
[extracted notices](npm/koffi/licenses) cover Koffi, node-addon-api and node-api-headers. The
[distribution records](native-packages.json) identify the three locked optional platform packages.
The retained records do not identify the original binary producer or toolchain.

## Canvas 1.0.9 and Skia

The [Canvas source and build files](recipes/canvas) at the published npm `gitHead` include the
complete `src` and `skia-c` trees, `Cargo.lock`, `build.rs`, toolchain settings and Skia helpers. The
[package catalog](native-packages.json) matches the main and three platform npm distributions to the
SLSA subjects and the [original publication jobs](recipes/canvas/jobs-34340650671.json). Signature
and trust-chain verification are outside that check. The publication workflow downloaded Skia assets.
Their historical producer, ten static libraries and Windows ICU data remain unavailable as original
build inputs.

| To change | Source and build instructions |
| --- | --- |
| Skia and its native dependencies | Use the [complete Skia source at the Canvas gitlink](skia-sources/SOURCE-ACCESS.md) and the [twelve selected codec and text sources](skia-dependency-sources/SOURCE-ACCESS.md). The guides map Skia’s `DEPS` revisions to source directories and notices, explain the GN edits, and identify the installed `.node` binding to replace after relinking. Windows also uses `icudtl.dat`. The [depot_tools notice](related-sources/depot-tools/LICENSE) belongs to the build tools. |
| Canvas allocator and AVIF encoder | The [five published crates and notices](cargo) contain the mimalloc wrappers and the selected libavif/libaom chain. The `repository-notice` directories hold the root notices omitted from the `libavif-sys` and `libaom-sys` archives. The published `libaom-sys` archive declares a dirty VCS base. Its build script accepts external static libraries. Its bundled AOM 3.11.0 is a separate input from Sharp’s POSIX 3.15.0 and Windows 3.14.1. |
| Other Canvas Cargo inputs | The [original compilation records](canvas-cargo-sources/SOURCE-ACCESS.md) include cache hits and separately identify `windows-link` from the `libloading` manifest. The same guide locates repository notices for published napi/simd crates that omit them. Use the [three current Cargo graphs](canvas-current-graphs/SOURCE-ACCESS.md) for default normal and build dependencies on Linux glibc, Windows MSVC and macOS arm64. A declared or compiled dependency alone does not establish which symbols the final binary links. |

## Verify a delivery or a modified build

- **Packaged release.** The [release workflow](../../../.github/workflows/release-package.yml) runs
  the [assembler](../package.js) and [material checks](../materials.js), then prepares the relocated
  delivery offline on each platform. In its `release.json`, follow `sourceOffers`,
  `knownMaterialLimitations` and `unresolvedDeclaredDependencyLicenseTexts`. Packaged dependency
  notices are under `third-party-licenses`. The
  [additional license catalog](../license-materials/index.json) identifies the generic GPL 3 and LGPL
  3 texts and their sources.
- **Current dependency selections.** The
  [Cargo graph workflow](../../../.github/workflows/native-source-graph.yml) captures the Canvas and
  librsvg host/target selections. The
  [Windows native graph workflow](../../../.github/workflows/windows-native-source-graph.yml) expands
  the MXE Make rules. Their receipts record the selected source inputs for the target and toolchain
  used.
- **Executable Linux replacement.** The
  [modified libvips build and consumer instructions](../native-recombination-linux/README.md) rebuild
  with compatible system prerequisites, replace the private runtime’s library, and verify PNG, JPEG
  and WebP through Sharp and MediaManager. Its receipt covers that Linux x64 glibc profile with
  current system libraries. The full vendor codec set and the other platforms lie outside this build.
