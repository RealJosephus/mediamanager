# Existing recording directory registration

`Program.cs` invokes the actual `Jellyfin.LiveTv.Recordings.RecordingsManager.CreateRecordingFolders` from the selected native build. Native `Directory.Exists` observes new private directories; the configuration manager and library manager are controlled call consumers. No stream, tuner, encoder, timer, or recording method is invoked.

The dynamic component differential binds `input.json`, the oracle source, and loaded assemblies. It compares directory registration and removal order, complete default library options, configuration mutation and save prefixes, controlled failure continuation, and the unchanged directory tree.

The reference run uses `src/Jellyfin.LiveTv/Recordings/RecordingsManager.cs`, `Emby.Server.Implementations/IO/ManagedFileSystem.cs`, and `MediaBrowser.Model/Configuration/LibraryOptions.cs`. Execute only through the authorized CI validation workflow.
