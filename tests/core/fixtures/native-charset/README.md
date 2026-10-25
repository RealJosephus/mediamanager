# Pinned UTF.Unknown detector oracle

The recorder calls UTF.Unknown 2.7.0 at revision
`208c278b75abd897aefa1e1175126eac5e4dbfaa` through `DetectFromBytes` and
`DetectFromStream` with 1,024-byte reads. It captures the confidence bits,
BOM flag, detected label and nullable .NET encoding name for each result.
Inputs cover multilingual strings, explicit byte boundaries and deterministic
binary data.

A separate export preserves the model constants in detector order. The
TypeScript detector reads these tables at runtime. The recorder in
`tools/compat/record-native-charset.mts` records the upstream source and
assembly hashes.
