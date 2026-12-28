import Foundation

/// The JSON contract with other languages. Every reply is `{"ok": value}` or
/// `{"error": {"code", "message"}}`.
public enum JSON {
    public static func reply(_ body: () throws -> some Encodable) -> String {
        do {
            return try encode(["ok": body()])
        } catch {
            let typed = error as? CalendarError ?? CalendarError(.eventKit, "\(error)")
            // Two strings always encode.
            return try! encode(["error": typed])
        }
    }

    public static func decode<Value: Decodable>(_ text: String) throws -> Value {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        do {
            return try decoder.decode(Value.self, from: Data(text.utf8))
        } catch {
            throw CalendarError(.invalidInput, "\(error)")
        }
    }

    /// The value as it comes back when it was written. A date then has whole seconds.
    static func written<Value: Codable>(_ value: Value) throws -> Value {
        try decode(encode(value))
    }

    private static func encode(_ value: some Encodable) throws -> String {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        return String(decoding: try encoder.encode(value), as: UTF8.self)
    }
}

extension CalendarDay: Codable {
    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let text = try container.decode(String.self)
        guard let day = CalendarDay(text) else {
            throw DecodingError.dataCorruptedError(in: container, debugDescription: "not a date: \(text)")
        }
        self = day
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        try container.encode(String(format: "%04d-%02d-%02d", year, month, day))
    }
}

extension Moment: Codable {
    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let text = try container.decode(String.self)
        if let day = CalendarDay(text) {
            self = .day(day)
        } else if text.wholeMatch(of: /[0-9-]+T[0-9]{2}:[0-9]{2}:[0-9]{2}/) != nil {
            self = .floating(text)
        } else {
            self = .instant(try container.decode(Date.self))
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .instant(let date): try container.encode(date)
        case .floating(let clockTime): try container.encode(clockTime)
        case .day(let day): try container.encode(day)
        }
    }
}

extension EventTime: Codable {
    private enum Key: String, CodingKey {
        case kind, start, end, timeZone, firstDay, lastDay
    }

    private enum Kind: String, Codable {
        case timed, allDay
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Key.self)
        switch try container.decode(Kind.self, forKey: .kind) {
        case .timed:
            self = .timed(
                start: try container.decode(Date.self, forKey: .start),
                end: try container.decode(Date.self, forKey: .end),
                timeZone: try container.decodeIfPresent(String.self, forKey: .timeZone)
            )
        case .allDay:
            self = .allDay(
                firstDay: try container.decode(CalendarDay.self, forKey: .firstDay),
                lastDay: try container.decode(CalendarDay.self, forKey: .lastDay)
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: Key.self)
        switch self {
        case .timed(let start, let end, let timeZone):
            try container.encode("timed", forKey: .kind)
            try container.encode(start, forKey: .start)
            try container.encode(end, forKey: .end)
            try container.encode(timeZone, forKey: .timeZone)
        case .allDay(let firstDay, let lastDay):
            try container.encode("allDay", forKey: .kind)
            try container.encode(firstDay, forKey: .firstDay)
            try container.encode(lastDay, forKey: .lastDay)
        }
    }
}

extension Due: Codable {
    private enum Key: String, CodingKey {
        case kind, date, at, timeZone
    }

    private enum Kind: String, Codable {
        case date, dateTime
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Key.self)
        switch try container.decode(Kind.self, forKey: .kind) {
        case .date:
            self = .date(try container.decode(CalendarDay.self, forKey: .date))
        case .dateTime:
            self = .dateTime(
                at: try container.decode(Date.self, forKey: .at),
                timeZone: try container.decodeIfPresent(String.self, forKey: .timeZone)
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: Key.self)
        switch self {
        case .date(let day):
            try container.encode(Kind.date, forKey: .kind)
            try container.encode(day, forKey: .date)
        case .dateTime(let at, let timeZone):
            try container.encode(Kind.dateTime, forKey: .kind)
            try container.encode(at, forKey: .at)
            try container.encode(timeZone, forKey: .timeZone)
        }
    }
}

extension Alert: Codable {
    private enum Key: String, CodingKey {
        case kind, seconds, at
    }

    private enum Kind: String, Codable {
        case offset, at, place
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: Key.self)
        switch try container.decode(Kind.self, forKey: .kind) {
        case .offset: self = .offset(seconds: try container.decode(Int.self, forKey: .seconds))
        case .at: self = .at(try container.decode(Date.self, forKey: .at))
        case .place: self = .place
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: Key.self)
        switch self {
        case .offset(let seconds):
            try container.encode(Kind.offset, forKey: .kind)
            try container.encode(seconds, forKey: .seconds)
        case .at(let date):
            try container.encode(Kind.at, forKey: .kind)
            try container.encode(date, forKey: .at)
        case .place:
            try container.encode(Kind.place, forKey: .kind)
        }
    }
}
