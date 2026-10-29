# Native remote-linked replacement

The test builds and runs the consumer against the designated Jellyfin assemblies on the current runner. It uses real SQLite persistence and filesystem discovery with warm CreateItems state. The original 2160p primary owns local versions and a persisted HTTP alternate through a ChildType=3 link. A BoxSet adds a manual incoming link.

PostgreSQL and Jellyfin are compared after two-version primary removal, three-version primary removal, and an exact-primary demotion followed by removal. Each step compares the operation result, the surviving version rows and relationships, the ordered external file cleanup calls, and the remaining physical media filenames. The recording binds the executed assembly bytes, input, and native output.
