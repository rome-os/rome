import Foundation

/// `GET /chat/sessions/:id/outputs`: the files the chat's agent wrote or
/// showed, newest first. A Concierge chat's list holds its task chats' too.
/// Only the fields the app reads; the wire type is
/// `packages/api-types/src/chat-outputs.ts`. docs/domains/chats.md#outputs
struct ChatOutputsResponse: Decodable, Hashable, Sendable {
    var outputs: [ChatOutput]
    /// Outputs from before Rome recorded them are still being read back, so
    /// the list may grow.
    var indexing: Bool

    private enum CodingKeys: String, CodingKey { case outputs, indexing }

    init(outputs: [ChatOutput], indexing: Bool = false) {
        self.outputs = outputs
        self.indexing = indexing
    }

    /// A row this build cannot read is left out, never the whole list.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        outputs = try c.decode([Lenient<ChatOutput>].self, forKey: .outputs).compactMap(\.value)
        indexing = try c.decodeIfPresent(Bool.self, forKey: .indexing) ?? false
    }

    private struct Lenient<T: Decodable>: Decodable {
        let value: T?
        init(from decoder: Decoder) throws { value = try? T(from: decoder) }
    }
}

/// One file, at the latest time the agent wrote or showed it.
struct ChatOutput: Codable, Identifiable, Hashable, Sendable {
    /// The task chat a Concierge chat's output came from.
    struct Source: Codable, Hashable, Sendable {
        var chatId: String
        var name: String
    }

    let id: String
    /// `written` or `shown`.
    var kind: String
    var name: String
    /// The link a chat message gives the file: `/projects/<project>/<path>`
    /// or `/api/assets/<name>`; nil when it has none.
    var link: String?
    var mimeType: String?
    /// What it previews as (`FileKind`'s raw value); nil from an older server.
    var fileKind: String?
    /// ISO 8601.
    var at: String
    /// The file is gone from where it was written, or the shown copy is.
    var missing: Bool
    var from: Source?
    /// `/api/chat/sessions/:id/outputs/:outputId/content`; nil while the file
    /// cannot be served.
    var contentUrl: String?
    /// `/api/chat/sessions/:id/outputs/:outputId/thumbnail`, asked with `?w=`
    /// for a small WebP of a picture the instance can shrink; nil otherwise.
    var thumbnailUrl: String? = nil
    /// Its file may get a share link: it can be served, is not in memory,
    /// and a shown copy names the file it copied. Nil from a server that
    /// shares no files.
    var shareable: Bool? = nil
    /// Its file's live share link; nil while it has none, and from a server
    /// that shares no files.
    var share: ShareLink? = nil

    var date: Date? { RomeDate.parse(at) }

    /// The live share link of an output's file. docs/domains/chats.md#share-link
    struct ShareLink: Codable, Hashable, Sendable {
        /// The link's id, which `DELETE /chat/shares/:id` revokes.
        var id: String
        /// `/share/<token>`, on the instance.
        var url: String
        /// The file's bytes differ from the copy the link opens, so updating
        /// the link would show something new. False while the file is gone.
        var stale: Bool
    }
}

/// The answer of `POST /chat/sessions/:id/outputs/:outputId/share`: the
/// file's link, new or given a fresh copy. Only the fields the app reads;
/// the wire type is `packages/api-types/src/shares.ts`.
struct OutputShareResult: Decodable, Hashable, Sendable {
    var id: String
    /// `/share/<token>`, on the instance.
    var url: String

    /// The link a share answers: the new or updated one, or, when a plain
    /// Share finds the file already has a link (409), that link, which the
    /// answer carries. A 409 without one, and any other failure, throws.
    static func of(_ reply: APIClient.RawReply, update: Bool) throws -> OutputShareResult {
        let decoder = JSONDecoder()
        if (200..<300).contains(reply.status) {
            guard let result = try? decoder.decode(Self.self, from: reply.data) else { throw APIError.decoding }
            return result
        }
        if reply.status == 409, !update, let conflict = try? decoder.decode(Conflict.self, from: reply.data) {
            return conflict.link
        }
        if reply.status == 404 { throw APIError.notFound }
        let message = (try? decoder.decode(JSONValue.self, from: reply.data))?["error"]?.string
        throw APIError.server(status: reply.status, message: message)
    }

    /// The 409 answer: the file's live link.
    private struct Conflict: Decodable {
        var link: OutputShareResult
    }
}
