import Vapor
import Fluent
import PrintPlexCore

struct FileKindCounts: Content {
    var stl: Int
    var threeMF: Int
    var obj: Int
    var step: Int
    var other: Int
    var unsorted: Int
}

/// `manualWorkLevel` mirrors the client's per-file difficulty picker.
/// `actualPrintTimeSec`/`actualFilamentGrams` are the real, measured values
/// (from the slicer once actually sliced, or a scale at the printer) —
/// entered from the "Impression réelle" block, they take priority over the
/// geometry-based estimate for display. The other PrintParams fields aren't
/// user-editable anywhere yet.
struct FileUpdateRequest: Content {
    var manualWorkLevel: String?
    var actualPrintTimeSec: Int?
    var actualFilamentGrams: Double?
}

struct FileController: RouteCollection {
    func boot(routes: RoutesBuilder) throws {
        let files = routes.grouped("api", "files")
        files.get(use: index)
        files.get("unsorted", use: unsorted)
        files.get("stats", use: stats)
        files.group(":fileID") { file in
            file.get(use: detail)
            file.patch(use: update)
            file.get("download", use: download)
            file.get("thumbnail", use: thumbnail)
            file.get("original", use: original)
            file.get("estimate", use: estimate)
        }
    }

    @Sendable
    func index(req: Request) async throws -> [FileDTO] {
        let kind = try? req.query.get(String.self, at: "kind")
        return try await Self.fetchIndex(kind: kind, on: req.db)
    }

    /// Flat file listing across the whole library (all projects + unsorted), optionally filtered by kind — backs the sidebar's "Types 3D" section, which (like the macOS app's equivalent list) shows files without their project context.
    static func fetchIndex(kind: String?, on db: Database) async throws -> [FileDTO] {
        var query = FileModel.query(on: db)
        if let kind, !kind.isEmpty {
            query = query.filter(\.$kindRaw == kind)
        }
        let models = try await query.sort(\.$fileName).all()
        return models.map { $0.toDTO() }
    }

    @Sendable
    func unsorted(req: Request) async throws -> [FileDTO] {
        try await Self.fetchUnsorted(on: req.db)
    }

    static func fetchUnsorted(on db: Database) async throws -> [FileDTO] {
        let models = try await FileModel.query(on: db)
            .filter(\.$project.$id == .null)
            .sort(\.$fileName)
            .all()
        return models.map { $0.toDTO() }
    }

    @Sendable
    func stats(req: Request) async throws -> FileKindCounts {
        try await Self.fetchStats(on: req.db)
    }

    /// How much of the 3MF library already has slicer predictions —
    /// "checked" files have been looked at by the scan, "sliced" ones carry
    /// slice_info values. `list` = "sliced" / "notSliced" / "unchecked"
    /// adds up to `limit` matching files (id + path).
    static func fetchSlicingStatus(list: String?, limit: Int, on db: Database) async throws -> SlicingStatus {
        let files = try await FileModel.query(on: db)
            .filter(\.$kindRaw == FileKind.threeMF.rawValue)
            .sort(\.$path)
            .all()
        func bucket(_ f: FileModel) -> String {
            guard let s = f.slicedStats else { return "unchecked" }
            return s.isEmpty ? "notSliced" : "sliced"
        }
        var status = SlicingStatus(total: files.count, sliced: 0, notSliced: 0, unchecked: 0, files: nil)
        for f in files {
            switch bucket(f) {
            case "sliced": status.sliced += 1
            case "notSliced": status.notSliced += 1
            default: status.unchecked += 1
            }
        }
        if let list {
            status.files = files.filter { bucket($0) == list }.prefix(max(1, limit)).map {
                SlicingStatus.FileRef(id: $0.id ?? UUID(), path: $0.path, slicedStats: $0.slicedStats)
            }
        }
        return status
    }

    /// Counts backing the sidebar badges — kept as a single aggregate query rather than making the client fetch every file just to count them.
    static func fetchStats(on db: Database) async throws -> FileKindCounts {
        async let stl = FileModel.query(on: db).filter(\.$kindRaw == FileKind.stl.rawValue).count()
        async let threeMF = FileModel.query(on: db).filter(\.$kindRaw == FileKind.threeMF.rawValue).count()
        async let obj = FileModel.query(on: db).filter(\.$kindRaw == FileKind.obj.rawValue).count()
        async let step = FileModel.query(on: db).filter(\.$kindRaw == FileKind.step.rawValue).count()
        async let other = FileModel.query(on: db).filter(\.$kindRaw == FileKind.other.rawValue).count()
        async let unsorted = FileModel.query(on: db).filter(\.$project.$id == .null).count()
        return try await FileKindCounts(
            stl: stl, threeMF: threeMF, obj: obj, step: step, other: other, unsorted: unsorted
        )
    }

    @Sendable
    func detail(req: Request) async throws -> FileDTO {
        try await find(req).toDTO()
    }

    /// Persists the per-file manual-work (difficulty) level chosen in the
    /// print estimate section — same field the macOS app writes to
    /// `file.printParams.manualWorkLevel` in SwiftData.
    @Sendable
    func update(req: Request) async throws -> FileDTO {
        let file = try await find(req)
        let body = try req.content.decode(FileUpdateRequest.self)
        return try await Self.applyUpdate(body, to: file, app: req.application)
    }

    static func applyUpdate(_ body: FileUpdateRequest, to file: FileModel, app: Application) async throws -> FileDTO {
        let db = app.db
        if body.manualWorkLevel != nil || body.actualPrintTimeSec != nil || body.actualFilamentGrams != nil {
            var params = file.printParams ?? PrintParamsDTO()
            if let level = body.manualWorkLevel { params.manualWorkLevel = level }
            if let time = body.actualPrintTimeSec { params.actualPrintTimeSec = time }
            if let grams = body.actualFilamentGrams { params.actualFilamentGrams = grams }
            file.printParams = params
        }
        try await file.save(on: db)
        await app.scanService.notifyLibraryChanged(projectID: file.$project.id)
        return file.toDTO()
    }

    @Sendable
    func download(req: Request) async throws -> Response {
        let file = try await find(req)
        let path = try MediaPath.safePath(for: file, in: req.application.appConfig)
        guard FileManager.default.fileExists(atPath: path) else {
            throw Abort(.notFound, reason: "Fichier absent du disque")
        }
        let response = req.fileio.streamFile(at: path)
        response.headers.replaceOrAdd(
            name: .contentDisposition,
            value: "attachment; filename=\"\(file.fileName).\(file.fileExtension)\""
        )
        return response
    }

    /// Render images get a small, compressed JPEG copy generated on first
    /// request and cached on disk — used everywhere except the project
    /// detail view's main gallery (see `original`), so browsing ~200 projects
    /// worth of cover photos doesn't mean loading them at full resolution.
    /// 3MF files get their embedded slicer thumbnail extracted and cached
    /// (QuickLook replacement).
    @Sendable
    func thumbnail(req: Request) async throws -> Response {
        let file = try await find(req)
        let config = req.application.appConfig
        let id = try file.requireID().uuidString

        if file.fileRole == .renderImage {
            let cachePath = config.thumbnailsPath + "/\(id).jpg"
            if FileManager.default.fileExists(atPath: cachePath) {
                return req.fileio.streamFile(at: cachePath)
            }
            let path = try MediaPath.safePath(for: file, in: config)
            guard FileManager.default.fileExists(atPath: path) else { throw Abort(.notFound) }
            let generated = await Task.detached(priority: .utility) {
                ImageThumbnailer.generateThumbnail(sourcePath: path, destinationPath: cachePath)
            }.value
            if generated, FileManager.default.fileExists(atPath: cachePath) {
                return req.fileio.streamFile(at: cachePath)
            }
            // vips missing or format it can't decode — still show the image,
            // just without the size savings.
            return req.fileio.streamFile(at: path)
        }

        let cachePath = config.thumbnailsPath + "/\(id).png"
        if FileManager.default.fileExists(atPath: cachePath) {
            return req.fileio.streamFile(at: cachePath)
        }
        if file.kind == .threeMF {
            let path = try MediaPath.safePath(for: file, in: config)
            let data = await Task.detached(priority: .utility) {
                ThreeMFParser.extractThumbnail(at: URL(fileURLWithPath: path))
            }.value
            guard let data else {
                throw Abort(.notFound, reason: "Pas de vignette embarquée dans ce .3mf")
            }
            try? data.write(to: URL(fileURLWithPath: cachePath))
            let response = Response(status: .ok, body: .init(data: data))
            response.headers.contentType = .png
            return response
        }

        throw Abort(.notFound, reason: "Pas de vignette pour ce type de fichier")
    }

    /// Full-resolution image or video, streamed inline (no `Content-Disposition`)
    /// — used by the project detail view's main gallery. `streamFile` handles
    /// `Range` requests on its own, which is what lets a `<video>`/`AVPlayer`
    /// seek without downloading the whole file first.
    @Sendable
    func original(req: Request) async throws -> Response {
        let file = try await find(req)
        guard file.fileRole == .renderImage || file.fileRole == .video else {
            throw Abort(.notFound, reason: "Pas une image ni une vidéo")
        }
        let path = try MediaPath.safePath(for: file, in: req.application.appConfig)
        guard FileManager.default.fileExists(atPath: path) else {
            throw Abort(.notFound, reason: "Fichier absent du disque")
        }
        return req.fileio.streamFile(at: path)
    }

    /// Accepts `?plateIndex=N` for multi-plate files (defaults to plate 0).
    @Sendable
    func estimate(req: Request) async throws -> PrintEstimate {
        let file = try await find(req)
        let query = try req.query.decode(EstimateQuery.self)
        return try await Self.fetchEstimate(file: file, query: query, on: req.db)
    }

    static func fetchEstimate(file: FileModel, query: EstimateQuery, on db: Database) async throws -> PrintEstimate {
        guard let stats = EstimateSupport.meshStats(for: file, plateIndex: query.plateIndex) else {
            throw Abort(.conflict, reason: "Pas de statistiques de maillage — lancez un scan d'abord")
        }
        let (printer, material, settings, manual) = try await EstimateSupport.inputs(query: query, on: db)
        return PrintEstimator.estimate(
            parsed: EstimateSupport.parserResult(from: stats),
            printer: printer, material: material,
            settings: settings, manualWork: manual
        ).applyingKnownValues(params: file.printParams,
                              sliced: EstimateSupport.slicedPlate(for: file, plateIndex: query.plateIndex),
                              material: material)
    }

    // MARK: - Helpers

    private func find(_ req: Request) async throws -> FileModel {
        try await Self.find(id: requireFileID(req), on: req.db)
    }

    static func find(id: UUID, on db: Database) async throws -> FileModel {
        guard let model = try await FileModel.find(id, on: db) else {
            throw Abort(.notFound, reason: "Fichier introuvable")
        }
        return model
    }

    private func requireFileID(_ req: Request) throws -> UUID {
        guard let id = req.parameters.get("fileID", as: UUID.self) else {
            throw Abort(.notFound, reason: "Fichier introuvable")
        }
        return id
    }
}

struct SlicingStatus: Content {
    struct FileRef: Content {
        var id: UUID
        var path: String
        var slicedStats: [SlicedPlateDTO]?
    }
    var total: Int
    var sliced: Int
    var notSliced: Int
    var unchecked: Int
    var files: [FileRef]?
}
