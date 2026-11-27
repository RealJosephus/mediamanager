# UserView thumbnail renderer

The recorder calls `SkiaEncoder.CreateImageCollage` and `StripCollageBuilder`
with isolated static images and application paths. `provenance.json` identifies
the source files, helper, build, execution and captured PNGs.

The pixel comparisons cover unscaled, downscaled, wide, transparent, skipped
invalid, empty and invalid-only inputs. The output is a 960 × 540 PNG.
Invalid-only input produces opaque black. Directory and GIF errors propagate
before the image is saved.

The recording also captures differences in upscaled RGB channels of one level
and differences in text placement and rasterization for Latin and fallback
fonts. These cases remain open. The raw images are available for comparison.
