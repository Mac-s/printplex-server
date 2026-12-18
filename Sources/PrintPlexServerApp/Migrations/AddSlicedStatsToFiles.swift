import Fluent

/// Adds per-plate slicer predictions (time, grams) read from sliced 3MF files.
/// NULL = not checked yet (the scan backfills it), [] = checked, nothing sliced.
struct AddSlicedStatsToFiles: AsyncMigration {
    func prepare(on database: Database) async throws {
        try await database.schema("files")
            .field("sliced_stats", .json)
            .update()
    }

    func revert(on database: Database) async throws {
        try await database.schema("files")
            .deleteField("sliced_stats")
            .update()
    }
}
