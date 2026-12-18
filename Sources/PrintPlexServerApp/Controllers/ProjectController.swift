import Vapor
import Fluent
import FluentSQL
import PrintPlexCore

struct ProjectUpdateRequest: Content {
    var name: String?
    var projectDescription: String?
    var category: String?
    var creator: String?
    var tags: [String]?
    var characters: [String]?
    var suggestedMaterials: [String]?
    var multiColor: Bool?
    var notes: String?
    var alreadyPrinted: Bool?
    var sourceUrl: String?
    var sourceHardware: [String]?
    var sourceEstimatedWeight: String?
    var sourceEstimatedPrintTime: String?
    var sourceInstructionImages: [String]?
    var sourceScrapeStatus: String?
    var sourceScrapeError: String?
    var shopifyProductId: String?
    var coverImageFileName: String?
}

/// Small allowlist HTML sanitizer for the description/notes rich editor
/// (Lot 5). Hand-rolled instead of pulling in an HTML-parsing dependency:
/// the tag set is fixed and tiny (7 tags), and this content is re-serialized
/// to Shopify, so it has to be re-checked here even though the client
/// already sanitizes on paste and before every save — the client can be
/// bypassed (direct API calls), the server can't.
enum RichHTMLSanitizer {
    private static let allowedTags: Set<String> = ["p", "strong", "em", "br", "ul", "li", "a"]
    private static let tagPattern = try! NSRegularExpression(pattern: "<(/?)([a-zA-Z0-9]+)([^>]*)>", options: [])

    static func sanitize(_ input: String) -> String {
        var html = stripWithContent(tag: "script", from: input)
        html = stripWithContent(tag: "style", from: html)

        let ns = html as NSString
        var result = ""
        var lastEnd = 0
        for match in tagPattern.matches(in: html, range: NSRange(location: 0, length: ns.length)) {
            result += ns.substring(with: NSRange(location: lastEnd, length: match.range.location - lastEnd))
            lastEnd = match.range.location + match.range.length

            let isClosing = ns.substring(with: match.range(at: 1)) == "/"
            let name = ns.substring(with: match.range(at: 2)).lowercased()
            guard allowedTags.contains(name) else { continue } // drop the tag, keep surrounding text

            if isClosing {
                if name != "br" { result += "</\(name)>" }
            } else if name == "br" {
                result += "<br>"
            } else if name == "a" {
                result += anchorOpenTag(attrs: ns.substring(with: match.range(at: 3)))
            } else {
                result += "<\(name)>"
            }
        }
        result += ns.substring(from: lastEnd)
        return result
    }

    private static func stripWithContent(tag: String, from html: String) -> String {
        guard let regex = try? NSRegularExpression(
            pattern: "<\(tag)\\b[^>]*>.*?</\(tag)>",
            options: [.caseInsensitive, .dotMatchesLineSeparators]
        ) else { return html }
        let ns = html as NSString
        return regex.stringByReplacingMatches(in: html, range: NSRange(location: 0, length: ns.length), withTemplate: "")
    }

    private static func anchorOpenTag(attrs: String) -> String {
        var out = "<a"
        if let href = attributeValue(named: "href", in: attrs) {
            let lowered = href.lowercased()
            if lowered.hasPrefix("http://") || lowered.hasPrefix("https://") || lowered.hasPrefix("mailto:") {
                out += " href=\"\(escapeAttribute(href))\" rel=\"noopener noreferrer\""
            }
        }
        if let title = attributeValue(named: "title", in: attrs) { out += " title=\"\(escapeAttribute(title))\"" }
        if attributeValue(named: "target", in: attrs) == "_blank" { out += " target=\"_blank\"" }
        return out + ">"
    }

    private static func attributeValue(named attrName: String, in attrs: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: "\\b\(attrName)\\s*=\\s*\"([^\"]*)\"", options: [.caseInsensitive]) else { return nil }
        let ns = attrs as NSString
        guard let match = regex.firstMatch(in: attrs, range: NSRange(location: 0, length: ns.length)) else { return nil }
        return ns.substring(with: match.range(at: 1))
    }

    private static func escapeAttribute(_ s: String) -> String {
        s.replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
    }
}

/// Adds/removes tags and characters on several projects at once. Server-side
/// (rather than the browser PATCHing each project) so the merge happens
/// against the real current values and the whole batch is a single request.
struct ProjectBatchUpdateRequest: Content {
    var ids: [UUID]
    var addTags: [String]?
    var removeTags: [String]?
    var addCharacters: [String]?
    var removeCharacters: [String]?
    /// Sets the same category/creator on every project; an empty string clears it.
    var category: String?
    var creator: String?
}

struct ProjectBatchUpdateResponse: Content {
    var updated: Int
}

struct ShopifyMatchResponse: Content {
    var product: ShopifyProduct
    var url: String?
}

/// Filters + pagination for the MCP `list_projects` tool only — the web
/// dashboard's own `/api/projects` route still returns the full list
/// unfiltered (its sidebar facet counts need every project in hand), so this
/// stays separate from `fetchIndex` rather than changing its signature.
struct ProjectListQuery: Content {
    var category: String?
    var creator: String?
    var tag: String?
    var character: String?
    var search: String?
    var limit: Int?
    var offset: Int?
}

/// Trimmed projection for `list_projects` — the full `ProjectDTO` (every
/// source_*/Shopify/estimate field) is ~300KB across the whole library, too
/// much for an agent to read in one call. `get_project` remains the way to
/// fetch everything about a single project.
struct ProjectListItem: Content {
    var id: UUID
    var name: String
    var category: String?
    var creator: String?
    var tags: [String]
    var characters: [String]
    var totalFileCount: Int
}

struct ProjectListPage: Content {
    var items: [ProjectListItem]
    var total: Int
    var limit: Int
    var offset: Int
}

struct ProjectController: RouteCollection {
    func boot(routes: RoutesBuilder) throws {
        let projects = routes.grouped("api", "projects")
        projects.get(use: index)
        projects.post("batch-update", use: batchUpdate)
        projects.group(":projectID") { project in
            project.get(use: detail)
            project.patch(use: update)
            project.get("estimate", use: estimate)
            project.get("shopify", use: shopifyMatch)
        }
    }

    @Sendable
    func batchUpdate(req: Request) async throws -> ProjectBatchUpdateResponse {
        let body = try req.content.decode(ProjectBatchUpdateRequest.self)
        guard !body.ids.isEmpty else { throw Abort(.badRequest, reason: "Aucun projet sélectionné") }
        var updated = 0
        for id in body.ids {
            guard let model = try await ProjectModel.find(id, on: req.db) else { continue }
            var update = ProjectUpdateRequest()
            let tags = Self.merged(model.tags, add: body.addTags, remove: body.removeTags)
            if tags != model.tags { update.tags = tags }
            let characters = Self.merged(model.characters ?? [], add: body.addCharacters, remove: body.removeCharacters)
            if characters != (model.characters ?? []) { update.characters = characters }
            if let category = body.category?.trimmingCharacters(in: .whitespacesAndNewlines),
               category != (model.category ?? "") { update.category = category }
            if let creator = body.creator?.trimmingCharacters(in: .whitespacesAndNewlines),
               creator != (model.creator ?? "") { update.creator = creator }
            guard update.tags != nil || update.characters != nil
                    || update.category != nil || update.creator != nil else { continue }
            _ = try await Self.applyUpdate(update, to: model, app: req.application)
            updated += 1
        }
        return ProjectBatchUpdateResponse(updated: updated)
    }

    /// Removes first, then appends whatever isn't already there — so adding a
    /// value a project already has is a no-op and order is otherwise kept.
    static func merged(_ current: [String], add: [String]?, remove: [String]?) -> [String] {
        let clean = { (values: [String]?) in (values ?? []).map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty } }
        let removals = Set(clean(remove))
        var result = current.filter { !removals.contains($0) }
        for value in clean(add) where !result.contains(value) { result.append(value) }
        return result
    }

    @Sendable
    func index(req: Request) async throws -> [ProjectDTO] {
        try await Self.fetchIndex(on: req.db)
    }

    static func fetchIndex(on db: Database) async throws -> [ProjectDTO] {
        let models = try await ProjectModel.query(on: db)
            .sort(\.$lastModifiedAt, .descending)
            .all()

        // One query for every project's files (instead of one query per
        // project) so cover image + part/file counts stay cheap even with
        // many projects — the grid view needs these on every card.
        //
        // Raw SQL on only the columns the cards need, not `FileModel.query`:
        // decoding ~15k full models (mesh stats, per-plate JSON…) through
        // Fluent took ~1s per call, and the dashboard re-reads this list on
        // every live change.
        let allFiles = try await Self.fileSummariesByProject(on: db)
        return models.map { model in
            let files = allFiles[model.id!] ?? []
            let (coverFileId, partsCount, totalFileCount, imageCount) = model.coverAndCounts(from: files)
            return model.toDTO(coverFileId: coverFileId, partsCount: partsCount,
                              totalFileCount: totalFileCount, imageCount: imageCount,
                              hasManualEstimate: model.hasManualEstimate(from: files))
        }
    }

    private struct FileSummaryRow: Decodable {
        var id: UUID
        var project_id: UUID
        var path: String
        var file_name: String
        var file_extension: String
        var file_role: String
        var manual: Int
    }

    private static func fileSummariesByProject(on db: Database) async throws -> [UUID: [FileSummary]] {
        guard let sql = db as? SQLDatabase else { throw Abort(.internalServerError, reason: "Base SQL requise") }
        let rows = try await sql.raw("""
            SELECT id, project_id, path, file_name, file_extension, file_role,
                   CASE WHEN json_extract(print_params, '$.actualPrintTimeSec') IS NOT NULL
                          OR json_extract(print_params, '$.actualFilamentGrams') IS NOT NULL
                        THEN 1 ELSE 0 END AS manual
            FROM files WHERE project_id IS NOT NULL
            """).all(decoding: FileSummaryRow.self)
        return Dictionary(grouping: rows.map {
            ($0.project_id, FileSummary(id: $0.id, path: $0.path, fileName: $0.file_name,
                                        fileExtension: $0.file_extension, fileRoleRaw: $0.file_role,
                                        hasManualEstimate: $0.manual != 0))
        }, by: { $0.0 }).mapValues { $0.map(\.1) }
    }

    static func fetchIndexPage(query: ProjectListQuery, on db: Database) async throws -> ProjectListPage {
        var items = try await fetchIndex(on: db)

        if let category = query.category, !category.isEmpty {
            items = items.filter { $0.category == category }
        }
        if let creator = query.creator, !creator.isEmpty {
            items = items.filter { $0.creator == creator }
        }
        if let tag = query.tag, !tag.isEmpty {
            items = items.filter { $0.tags.contains(tag) }
        }
        if let character = query.character, !character.isEmpty {
            items = items.filter { $0.characters.contains(character) }
        }
        if let search = query.search, !search.isEmpty {
            let needle = search.lowercased()
            items = items.filter { project in
                project.name.lowercased().contains(needle)
                    || (project.category ?? "").lowercased().contains(needle)
                    || (project.creator ?? "").lowercased().contains(needle)
                    || project.tags.contains { $0.lowercased().contains(needle) }
                    || project.characters.contains { $0.lowercased().contains(needle) }
            }
        }

        let total = items.count
        let limit = min(max(query.limit ?? 50, 1), 200)
        let offset = max(query.offset ?? 0, 0)
        let page = items.dropFirst(offset).prefix(limit).map { project in
            ProjectListItem(id: project.id, name: project.name, category: project.category,
                             creator: project.creator, tags: project.tags, characters: project.characters,
                             totalFileCount: project.totalFileCount)
        }
        return ProjectListPage(items: Array(page), total: total, limit: limit, offset: offset)
    }

    @Sendable
    func detail(req: Request) async throws -> ProjectDTO {
        try await Self.fetchDetail(id: requireProjectID(req), on: req.db)
    }

    static func fetchDetail(id: UUID, on db: Database) async throws -> ProjectDTO {
        let model = try await find(id: id, on: db)
        let files = try await FileModel.query(on: db)
            .filter(\.$project.$id == model.requireID())
            .sort(\.$fileName)
            .all()
        let summaries = files.map(\.summary)
        let (coverFileId, partsCount, totalFileCount, imageCount) = model.coverAndCounts(from: summaries)
        return model.toDTO(files: files.map { $0.toDTO() }, coverFileId: coverFileId,
                          partsCount: partsCount, totalFileCount: totalFileCount, imageCount: imageCount,
                          hasManualEstimate: model.hasManualEstimate(from: summaries))
    }

    /// Updates project metadata in the DB **and** in the folder's info.json,
    /// so the library stays the source of truth for the next scan.
    @Sendable
    func update(req: Request) async throws -> ProjectDTO {
        let model = try await find(req)
        let body = try req.content.decode(ProjectUpdateRequest.self)
        return try await Self.applyUpdate(body, to: model, app: req.application)
    }

    static func applyUpdate(_ body: ProjectUpdateRequest, to model: ProjectModel, app: Application) async throws -> ProjectDTO {
        let db = app.db
        // `String?` can't distinguish "field omitted" from "explicitly cleared"
        // over JSON — both decode to nil. So for category/creator, an empty
        // string is the client's way of asking to clear the field (the "À
        // faire" incomplete-metadata check already treats empty as missing,
        // and this is what the sidebar's "Supprimer" context menu sends).
        let sanitizedDescription = body.projectDescription.map(RichHTMLSanitizer.sanitize)
        let sanitizedNotes = body.notes.map(RichHTMLSanitizer.sanitize)

        if let v = body.name { model.name = v }
        if let v = sanitizedDescription { model.projectDescription = v }
        if let v = body.category { model.category = v.isEmpty ? nil : v }
        if let v = body.creator { model.creator = v.isEmpty ? nil : v }
        if let v = body.tags { model.tags = v }
        if let v = body.characters { model.characters = v }
        if let v = body.suggestedMaterials { model.suggestedMaterials = v }
        if let v = body.multiColor { model.multiColor = v }
        if let v = sanitizedNotes { model.notes = v }
        if let v = body.alreadyPrinted { model.alreadyPrinted = v }
        if let v = body.sourceUrl { model.sourceUrl = v.isEmpty ? nil : v }
        if let v = body.sourceHardware { model.sourceHardware = v }
        if let v = body.sourceEstimatedWeight { model.sourceEstimatedWeight = v.isEmpty ? nil : v }
        if let v = body.sourceEstimatedPrintTime { model.sourceEstimatedPrintTime = v.isEmpty ? nil : v }
        if let v = body.sourceInstructionImages { model.sourceInstructionImages = v }
        // DB-only (see ProjectDTO) — no info.json mirror below, unlike the other source_* fields.
        if let v = body.sourceScrapeStatus { model.sourceScrapeStatus = v.isEmpty ? nil : v }
        if let v = body.sourceScrapeError { model.sourceScrapeError = v.isEmpty ? nil : v }
        if let v = body.shopifyProductId { model.shopifyProductId = v.isEmpty ? nil : v }
        if let v = body.coverImageFileName { model.coverImageFileName = v }
        try await model.save(on: db)
        await app.scanService.notifyLibraryChanged(projectID: model.id)

        try LibraryScanner.updateProjectInfo(in: model.folderPath) { info in
            if let v = body.name { info.nom = v }
            if let v = sanitizedDescription { info.description = v }
            if let v = body.category { info.categorie = v.isEmpty ? nil : v }
            if let v = body.creator { info.createur = v.isEmpty ? nil : v }
            if let v = body.tags { info.tags = v }
            if let v = body.characters { info.personnages = v }
            if let v = body.suggestedMaterials { info.materiaux_suggeres = v }
            if let v = body.multiColor { info.multi_couleur = v }
            if let v = sanitizedNotes { info.notes = v }
            if let v = body.alreadyPrinted { info.deja_imprime = v }
            if let v = body.sourceUrl { info.source_url = v.isEmpty ? nil : v }
            if let v = body.sourceHardware { info.source_hardware = v }
            if let v = body.sourceEstimatedWeight { info.source_estimated_weight = v.isEmpty ? nil : v }
            if let v = body.sourceEstimatedPrintTime { info.source_estimated_print_time = v.isEmpty ? nil : v }
            if let v = body.sourceInstructionImages { info.source_instruction_images = v }
            if let v = body.shopifyProductId { info.shopify_product_id = v.isEmpty ? nil : v }
            if let v = body.coverImageFileName { info.image_principale = v }
        }

        return model.toDTO()
    }

    /// Combined estimate over every 3MF part that has parsed mesh stats.
    @Sendable
    func estimate(req: Request) async throws -> PrintEstimate {
        let id = try requireProjectID(req)
        let query = try req.query.decode(EstimateQuery.self)
        return try await Self.fetchEstimate(id: id, query: query, on: req.db)
    }

    static func fetchEstimate(id: UUID, query: EstimateQuery, on db: Database) async throws -> PrintEstimate {
        let model = try await find(id: id, on: db)
        let files = try await FileModel.query(on: db)
            .filter(\.$project.$id == model.requireID())
            .all()

        let (printer, material, settings, manual) = try await EstimateSupport.inputs(query: query, on: db)

        let estimates = files.compactMap { file -> PrintEstimate? in
            guard file.fileRole == .modelPart, let stats = file.meshStats else { return nil }
            return PrintEstimator.estimate(
                parsed: EstimateSupport.parserResult(from: stats),
                printer: printer, material: material, settings: settings
            ).applyingKnownValues(params: file.printParams,
                                  sliced: EstimateSupport.slicedPlate(for: file, plateIndex: 0),
                                  material: material)
        }
        guard !estimates.isEmpty else {
            throw Abort(.conflict, reason: "Aucune pièce avec statistiques de maillage — lancez un scan d'abord")
        }

        let base = PrintEstimator.total(estimates: estimates, printer: printer, material: material)
        guard manual != .aucun else { return base }
        // Manual work applies once per project, not per part
        return PrintEstimate(
            filamentLengthM: base.filamentLengthM,
            filamentWeightG: base.filamentWeightG,
            printTimeSeconds: base.printTimeSeconds,
            layerCount: base.layerCount,
            fitsOnBed: base.fitsOnBed,
            printerName: base.printerName,
            materialName: base.materialName,
            filamentCostEur: base.filamentCostEur,
            timeCostEur: base.timeCostEur,
            manualCostEur: manual.cost,
            printTimeSource: base.printTimeSource,
            filamentSource: base.filamentSource
        )
    }

    @Sendable
    func shopifyMatch(req: Request) async throws -> ShopifyMatchResponse {
        try await Self.fetchShopifyMatch(id: requireProjectID(req), app: req.application)
    }

    static func fetchShopifyMatch(id: UUID, app: Application) async throws -> ShopifyMatchResponse {
        guard let cache = app.shopifyCache else {
            throw Abort(.serviceUnavailable, reason: "Shopify non configuré (SHOPIFY_STORE_DOMAIN / SHOPIFY_ACCESS_TOKEN)")
        }
        let model = try await find(id: id, on: app.db)
        do {
            _ = try await cache.productsSyncingIfNeeded()
        } catch {
            throw ShopifyController.abortify(error)
        }
        guard let product = await cache.match(projectName: model.name,
                                              explicitProductId: model.shopifyProductId) else {
            throw Abort(.notFound, reason: "Aucun produit Shopify correspondant")
        }
        return ShopifyMatchResponse(product: product,
                                    url: await cache.url(for: product)?.absoluteString)
    }

    private func find(_ req: Request) async throws -> ProjectModel {
        try await Self.find(id: requireProjectID(req), on: req.db)
    }

    static func find(id: UUID, on db: Database) async throws -> ProjectModel {
        guard let model = try await ProjectModel.find(id, on: db) else {
            throw Abort(.notFound, reason: "Projet introuvable")
        }
        return model
    }

    private func requireProjectID(_ req: Request) throws -> UUID {
        guard let id = req.parameters.get("projectID", as: UUID.self) else {
            throw Abort(.notFound, reason: "Projet introuvable")
        }
        return id
    }
}
