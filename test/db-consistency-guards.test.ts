import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript-ast";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { listMyReservations } from "../src/reservations/my-reservations";
import { getUpcomingReservations } from "../src/reservations/public-submit";
import { createMigratedSqliteD1, type SqliteD1Database } from "./helpers/sqlite-d1";

describe("reservation service compatibility", () => {
  let db: SqliteD1Database;
  const primaryService = "service_kyoto_default_60";
  const secondaryService = "service_kyoto_secondary";

  beforeEach(() => {
    db = createMigratedSqliteD1();
    db.sqlite.exec(`
      INSERT INTO customers (id, display_name) VALUES ('customer', 'Test Customer');
      INSERT INTO line_identities (id, customer_id, channel_id, line_user_id)
        VALUES ('line', 'customer', 'test-channel', 'test-user');
    `);
    db.sqlite.prepare("UPDATE services SET name = 'Current primary' WHERE id = ?").run(primaryService);
    db.sqlite.prepare("INSERT INTO services (id, store_id, name, duration_minutes) VALUES (?, 'kyoto', 'Current secondary', 30)")
      .run(secondaryService);

    const insertReservation = db.sqlite.prepare(`
      INSERT INTO reservations (
        id, idempotency_key, store_id, service_id, customer_id, resource_id, line_identity_id,
        source, status, start_at, end_at, duration_minutes
      ) VALUES (?, ?, 'kyoto', ?, 'customer', 'resource_kyoto_calendar', 'line', 'admin', 'confirmed', ?, ?, ?)
    `);
    insertReservation.run("legacy", "legacy-key", primaryService, "2026-06-01T01:00:00.000Z", "2026-06-01T02:00:00.000Z", 60);
    insertReservation.run("multi", "multi-key", primaryService, "2026-06-01T03:00:00.000Z", "2026-06-01T04:30:00.000Z", 90);

    const insertSnapshot = db.sqlite.prepare(`
      INSERT INTO reservation_services (reservation_id, service_id, display_order, name_snapshot, duration_minutes)
      VALUES ('multi', ?, ?, ?, ?)
    `);
    insertSnapshot.run(secondaryService, 1, "Booked secondary", 30);
    insertSnapshot.run(primaryService, 0, "Booked primary", 60);
  });

  afterEach(() => db?.sqlite.close());

  it("resolves both legacy and multi-menu reservations consistently in public reads", async () => {
    const d1 = db as unknown as D1Database;
    const nowIso = "2026-05-31T00:00:00.000Z";
    const mine = await listMyReservations(d1, { lineIdentityId: "line", nowIso });
    const upcoming = await getUpcomingReservations(d1, "customer", nowIso);

    expect(mine.map(({ id, serviceId, serviceName, durationMinutes }) => ({ id, serviceId, serviceName, durationMinutes })))
      .toEqual([
        { id: "legacy", serviceId: primaryService, serviceName: "Current primary", durationMinutes: 60 },
        { id: "multi", serviceId: primaryService, serviceName: "Booked primary / Booked secondary", durationMinutes: 90 }
      ]);
    expect(upcoming.map(({ reservationId, serviceName }) => ({ reservationId, serviceName }))).toEqual([
      { reservationId: "legacy", serviceName: "Current primary" },
      { reservationId: "multi", serviceName: "Booked primary / Booked secondary" }
    ]);
  });

  it("requires a valid legacy service reference even with snapshots", () => {
    expect(db.sqlite.prepare("PRAGMA table_info(reservations)").all()).toContainEqual(
      expect.objectContaining({ name: "service_id", type: "TEXT", notnull: 1 })
    );
    expect(db.sqlite.prepare("PRAGMA foreign_key_list(reservations)").all()).toContainEqual(
      expect.objectContaining({ from: "service_id", table: "services", to: "id", on_delete: "RESTRICT" })
    );
    const updatePrimary = db.sqlite.prepare("UPDATE reservations SET service_id = ? WHERE id = 'multi'");
    expect(() => updatePrimary.run(null)).toThrow(/store_reference_mismatch|NOT NULL constraint failed/);
    expect(() => updatePrimary.run("missing")).toThrow(/store_reference_mismatch|FOREIGN KEY constraint failed/);
    expect(() => db.sqlite.prepare("DELETE FROM services WHERE id = ?").run(primaryService))
      .toThrow(/FOREIGN KEY constraint failed/);
  });

  it("keeps snapshot service references and display positions valid and unique per reservation", () => {
    const insertSnapshot = db.sqlite.prepare(`
      INSERT INTO reservation_services (reservation_id, service_id, display_order, name_snapshot, duration_minutes)
      VALUES (?, ?, ?, 'Extra snapshot', 30)
    `);
    expect(() => insertSnapshot.run("multi", primaryService, 2)).toThrow(/UNIQUE constraint failed/);
    expect(() => insertSnapshot.run("multi", "service_kyoto_massage_upper_30", 1)).toThrow(/UNIQUE constraint failed/);
    expect(() => insertSnapshot.run("multi", "missing", 2)).toThrow(/store_reference_mismatch|FOREIGN KEY constraint failed/);
    expect(() => insertSnapshot.run("missing", primaryService, 0)).toThrow(/store_reference_mismatch|FOREIGN KEY constraint failed/);
    expect(() => db.sqlite.prepare("DELETE FROM services WHERE id = ?").run(secondaryService))
      .toThrow(/FOREIGN KEY constraint failed/);

    db.sqlite.exec("DELETE FROM reservations WHERE id = 'multi'");
    expect(db.sqlite.prepare("SELECT reservation_id FROM reservation_services").all()).toEqual([]);
    expect(db.sqlite.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
  });
});

// Existing SQLite-format writes preserve the storage contract of these columns.
// Match the assignment or the known INSERT values before the clock token so a
// WHERE comparison in the same statement still gets checked.
const legacyClockWrites: Record<string, RegExp[]> = {
  "src/google/import-sync.ts": [
    /^UPDATE (?:external_blocks|reservations|notification_jobs) SET (?:(?!\b(?:WHERE|SELECT|CASE)\b).)*\bupdated_at\s*=\s*$/i,
    /^UPDATE google_calendar_events SET status = 'deleted', last_seen_at\s*=\s*$/i,
    /^INSERT INTO google_calendar_events \([^)]*google_updated_at, last_seen_at, last_imported_at,[^)]*\) (?:VALUES \(\s*|SELECT )(?:(?:\?|NULL), ){8}(?:CURRENT_TIMESTAMP, )?$/i
  ],
  "src/routes/admin-api.ts": [
    /^(?:UPDATE customers AS c SET \? = \?, )?updated_at\s*=\s*$/i
  ],
  "src/notifications/admin-push.ts": [
    /^INSERT INTO admin_push_subscriptions .* ON CONFLICT\(endpoint\) DO UPDATE SET (?:(?!\bWHERE\b).)*\bcreated_at\s*=\s*$/i
  ]
};

const compactSql = (sql: string) => sql.replace(/\s+/g, " ").trimStart();
const clockFunctions = /^(?:datetime|date|time|julianday|unixepoch|strftime)$/i;
const rawClock = /^(?:CURRENT_TIMESTAMP|['"](?:now|CURRENT_TIMESTAMP)['"])$/i;
const sqliteTimestamp = /^(['"])\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?\1$/;
const isoFormat = "strftime:'%Y-%m-%dT%H:%M:%fZ'";
const comparison = /^(?:<=|>=|<>|!=|==|[<>=]|IS)$/i;
const queryKeyword = /^(?:AND|AS|BETWEEN|BY|CASE|ELSE|EXISTS|FROM|HAVING|IN|INTO|IS|JOIN|LIMIT|NOT|ON|OR|ORDER|RETURNING|SELECT|SET|THEN|UPDATE|VALUES|WHEN|WHERE)$/i;

type SqlToken = { text: string; index: number; end: number; args?: SqlToken[] };

// Keep parenthesized expressions and clock calls together when scanning operands.
const sqlTokens = (sql: string) => {
  const tokens: SqlToken[] = [];
  const levels = [tokens];
  const pattern = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:""|[^"])*"|[a-z_]\w*(?:\s*\.\s*[a-z_]\w*)?|[:@$]\w+|\?\d*|\d+(?:\.\d+)?|<=|>=|<>|!=|==|\S/gi;
  for (const { 0: text, index } of sql.matchAll(pattern)) {
    if (text.startsWith("--") || text.startsWith("/*")) continue;
    const level = levels.at(-1)!;
    const end = index + text.length;
    if (text === "(") {
      const previous = level.at(-1);
      const call = previous && /^[a-z_]\w*$/i.test(previous.text) && !queryKeyword.test(previous.text);
      const group = call ? level.pop()! : { text, index, end };
      group.args = [];
      level.push(group);
      levels.push(group.args);
    } else if (text === ")" && levels.length > 1) {
      levels.pop();
      levels.at(-1)!.at(-1)!.end = end;
    } else {
      level.push({ text, index, end });
    }
  }
  return tokens;
};

const groupedOperand = (tokens: SqlToken[]): SqlToken => tokens.length === 1
  ? tokens[0]
  : { text: "(", index: tokens[0].index, end: tokens.at(-1)!.end, args: tokens };

const ungroup = (token: SqlToken): SqlToken =>
  token.text === "(" && token.args?.length === 1 ? ungroup(token.args[0]) : token;

const clockOrigin = (token: SqlToken): SqlToken | undefined => {
  const expression = ungroup(token);
  const { text, args } = expression;
  if (!args) return rawClock.test(text) || sqliteTimestamp.test(text) ? expression : undefined;
  if (!clockFunctions.test(text)) return undefined;
  const timeArg = args[text.toLowerCase() === "strftime" ? 2 : 0];
  return timeArg ? clockOrigin(timeArg) : expression;
};

const normalizedFormat = (token: SqlToken) => {
  const { text, args } = ungroup(token);
  if (!args || !clockFunctions.test(text)) return undefined;
  const name = text.toLowerCase();
  if (name !== "strftime") return name;
  const format = args[0]?.text;
  return format?.startsWith("'") ? "strftime:" + format : undefined;
};

// These columns are written as ISO instants by the reservation and lock paths.
// Mixed-format columns such as audit_logs.created_at need explicit normalization.
const isoColumns = new Map([
  ["reservations", ["start_at", "end_at", "pending_expires_at"]],
  ["external_blocks", ["start_at", "end_at"]],
  ["slot_locks", ["slot_at", "expires_at"]],
  ["customer_time_locks", ["slot_at", "expires_at"]],
  ["idempotency_keys", ["expires_at"]]
]);

const tableReferences = (tokens: SqlToken[]) => tokens.flatMap(({ text }, index) => {
  if (!/^(?:FROM|JOIN|UPDATE)$/i.test(text)) return [];
  const table = tokens[index + 1]?.text.toLowerCase();
  if (!table) return [];
  const alias = tokens[index + 2]?.text.toLowerCase();
  const qualifier = alias === "as" ? tokens[index + 3]?.text.toLowerCase() : alias;
  return [{ table, qualifier: qualifier && !queryKeyword.test(qualifier) ? qualifier : table }];
});

const hasCompatibleFormat = (token: SqlToken, format: string, tables: ReturnType<typeof tableReferences>) => {
  if (normalizedFormat(token) === format) return true;
  if (format !== isoFormat) return false;
  const reference = ungroup(token);
  if (reference.args) return false;
  const parts = reference.text.toLowerCase().split(/\s*\.\s*/);
  const column = parts.at(-1)!;
  const matchingTables = parts.length === 1
    ? tables
    : tables.filter(({ table, qualifier }) => parts[0] === table || parts[0] === qualifier);
  return matchingTables.length === 1 && isoColumns.get(matchingTables[0].table)?.includes(column);
};

const comparisonOperands = (tokens: SqlToken[], index: number, assignment: boolean) => {
  const word = (offset: number) => tokens[index + offset]?.text.toUpperCase();
  const operands: (SqlToken | undefined)[] = [];
  if (word(-1) === "BETWEEN" || word(-1) === "AND") {
    // The AND before an upper bound belongs to BETWEEN only if it follows
    // that operator without crossing another predicate.
    const rangeStart = word(-1) === "BETWEEN" ? index - 1 : tokens.findLastIndex(
      ({ text }, pos) => pos < index - 1 && /^(?:BETWEEN|AND|OR|WHERE|WHEN|THEN|ON|HAVING|;|,)$/i.test(text)
    );
    if (tokens[rangeStart]?.text.toUpperCase() === "BETWEEN") {
      const subject = tokens[rangeStart - 1]?.text.toUpperCase() === "NOT" ? rangeStart - 2 : rangeStart - 1;
      operands.push(tokens[subject]);
    }
  }
  const between = word(1) === "NOT" ? 2 : 1;
  if (word(between) === "BETWEEN" && word(between + 2) === "AND") {
    operands.push(tokens[index + between + 1], tokens[index + between + 3]);
  }
  if (!assignment && comparison.test(word(-1) ?? "")) operands.push(tokens[index - 2]);
  if (word(-1) === "NOT" && word(-2) === "IS") operands.push(tokens[index - 3]);
  if (comparison.test(word(1) ?? "")) operands.push(tokens[index + (word(1) === "IS" && word(2) === "NOT" ? 3 : 2)]);
  return operands;
};

type ClockContext = { operands: ReturnType<typeof comparisonOperands>; format?: string };

const unsafeSqlClocks = (sql: string, file = "") => {
  const unsafe = new Map<number, string>();
  const scan = (
    tokens: SqlToken[],
    inheritedWrite = false,
    outerTables: ReturnType<typeof tableReferences> = [],
    inheritedContext: ClockContext = { operands: [] }
  ) => {
    const localTables = tableReferences(tokens);
    const tables = localTables.length ? localTables : outerTables;
    let enclosing = inheritedContext;
    let inserting = false;
    let writing = inheritedWrite;
    let assigning = false;
    for (const [index, token] of tokens.entries()) {
      const word = token.text.toUpperCase();
      if (word === "INSERT" || word === "REPLACE") inserting = true;
      if (word === "SELECT" || word === "VALUES" || word === "SET") {
        assigning = word === "SET";
        writing = assigning || inserting || inheritedWrite;
      }
      if (word === "SELECT") enclosing = { operands: [] };
      if (/^(?:FROM|WHERE|ON|HAVING|RETURNING|;)$/.test(word)) {
        enclosing = { operands: [] };
        assigning = false;
        writing = false;
        if (word === ";") inserting = false;
      }

      const origin = clockOrigin(token);
      if (!origin && !token.args) continue;

      const assignment = assigning && tokens[index - 1]?.text === "="
        && /^(?:SET|,)$/i.test(tokens[index - 3]?.text ?? "");
      const localOperands = comparisonOperands(tokens, index, assignment);
      // Each local predicate compares its own operands in their own formats.
      const operands = localOperands.length ? localOperands : enclosing.operands;
      const format = (localOperands.length ? undefined : enclosing.format) ?? normalizedFormat(token);
      if (!origin) {
        const args = token.args;
        if (!args) continue;
        if (word === "NULLIF") {
          const comma = args.findIndex(({ text }) => text === ",");
          if (comma > 0 && comma < args.length - 1) {
            const left = args.slice(0, comma);
            const right = args.slice(comma + 1);
            // NULLIF compares both arguments and returns the first when they differ.
            scan(left, false, tables, { operands: [groupedOperand(right)] });
            scan(right, false, tables, { operands: [groupedOperand(left)] });
            scan(left, writing, tables, { operands, format });
            continue;
          }
        }
        scan(args, writing, tables, { operands, format });
        continue;
      }
      const before = sql.slice(0, origin.index);
      const after = sql.slice(origin.end);
      if (origin.text.toUpperCase() === "CURRENT_TIMESTAMP" && /^\s*(?:[,)]|WHERE\b|$)/i.test(after)
        && legacyClockWrites[file]?.some((pattern) => pattern.test(compactSql(before)))) continue;

      const validTimeArg = !/^['"]CURRENT_TIMESTAMP['"]$/i.test(origin.text);
      if (format && validTimeArg && operands.length
        && operands.every((operand) => operand && hasCompatibleFormat(operand, format, tables))) continue;
      if (!operands.length && (format && validTimeArg && (!writing || format === isoFormat)
        || !writing && sqliteTimestamp.test(origin.text))) continue;

      unsafe.set(origin.index, compactSql(sql.slice(Math.max(0, origin.index - 48), origin.end + 32)).trimEnd());
    }
  };
  scan(sqlTokens(sql));
  return [...unsafe.values()];
};

const sourceClockViolations = (file: string, text: string) => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const violations: string[] = [];
  const visit = (node: ts.Node) => {
    const sql = ts.isStringLiteralLike(node) ? node.text : ts.isTemplateExpression(node)
      ? node.head.text + node.templateSpans.map(({ literal }) => `?${literal.text}`).join("")
      : "";
    if (/\b(?:CURRENT_TIMESTAMP|datetime|date|time|julianday|unixepoch|strftime)\b|['"]now['"]|['"]\d{4}-\d\d-\d\d /i.test(sql)) {
      const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
      violations.push(...unsafeSqlClocks(sql, file).map((problem) => `${file}:${line + 1} ${problem}`));
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return violations;
};

describe("SQL timestamp consistency", () => {
  it.each([
    "SELECT id FROM jobs WHERE expires_at < 'now'",
    "SELECT id FROM jobs WHERE CURRENT_TIMESTAMP >= jobs.expires_at",
    "SELECT id FROM jobs WHERE expires_at BETWEEN ? AND CURRENT_TIMESTAMP",
    "SELECT id FROM reservations WHERE start_at BETWEEN datetime('now') AND ?",
    "SELECT id FROM reservations WHERE start_at NOT BETWEEN datetime(?) AND (datetime('now', '+1 hour'))",
    "SELECT id FROM reservations WHERE start_at BETWEEN COALESCE(?1, ?2) AND datetime()",
    "SELECT id FROM reservations WHERE start_at BETWEEN ?1 || 'Z' AND datetime()",
    "SELECT id FROM reservations WHERE datetime('now') BETWEEN datetime(start_at) AND end_at",
    "SELECT id FROM reservations WHERE start_at BETWEEN COALESCE(datetime('now'), ?) AND datetime(?)",
    "SELECT id FROM reservations WHERE start_at < COALESCE(datetime('now'), ?)",
    "SELECT strftime('%Y-%m-%dT%H:%M:%fZ', CASE WHEN start_at < COALESCE(datetime('now'), ?) THEN end_at END) FROM reservations",
    "SELECT id FROM reservations WHERE end_at > strftime('%Y-%m-%dT%H:%M:%fZ', NULLIF(start_at, datetime('now')))",
    "SELECT id FROM reservations WHERE end_at > strftime('%Y-%m-%dT%H:%M:%fZ', NULLIF(start_at COLLATE BINARY, datetime('now')))",
    "SELECT id FROM reservations WHERE end_at > NULLIF(datetime('now'), datetime(?))",
    "SELECT id FROM reservations WHERE start_at = IFNULL(?, datetime('now'))",
    "SELECT id FROM reservations WHERE start_at < (COALESCE(NULLIF(datetime('now'), ?), ?))",
    "SELECT id FROM reservations WHERE id = COALESCE((SELECT id FROM reservations WHERE start_at < datetime('now')), ?)",
    "SELECT id FROM jobs WHERE expires_at < datetime('now', '+1 hour')",
    "SELECT id FROM jobs WHERE datetime(created_at) < ? AND expires_at < datetime('now')",
    "SELECT id FROM jobs WHERE datetime('now') > expires_at AND datetime(created_at) < ?",
    "SELECT id FROM jobs WHERE julianday('now') >= expires_at",
    "UPDATE jobs SET expires_at = CURRENT_TIMESTAMP WHERE id = ?",
    "INSERT INTO jobs (expires_at) VALUES ('now')",
    "INSERT INTO reservations (id, start_at) VALUES (?, datetime('now'))",
    "INSERT INTO reservations (id, start_at) VALUES (?, ?), (?, CURRENT_TIMESTAMP)",
    "INSERT INTO reservations (start_at) SELECT datetime('now') FROM jobs",
    "UPDATE reservations SET start_at = COALESCE(?, datetime('now'))",
    "UPDATE reservations SET start_at = '2026-06-01 10:30:00.123' WHERE id = ?",
    "INSERT INTO reservations (start_at) VALUES (?) ON CONFLICT(id) DO UPDATE SET start_at = strftime('%Y-%m-%d %H:%M:%S', 'now')",
    "SELECT id FROM audit_logs WHERE created_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    "SELECT id FROM audit_logs a WHERE strftime('%Y-%m-%dT%H:%M:%fZ', 'now') <= a.created_at",
    "SELECT id FROM audit_logs WHERE created_at BETWEEN ? AND strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    "SELECT id FROM audit_logs WHERE datetime(created_at) < strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    "SELECT id FROM jobs WHERE expires_at < datetime()",
    "SELECT id FROM jobs WHERE expires_at BETWEEN ? AND date(/* implicit now */)",
    "UPDATE reservations SET start_at = time()"
  ])("flags an unnormalized SQL clock in %s", (sql) => {
    expect(unsafeSqlClocks(sql)).toHaveLength(1);
  });

  it("checks both BETWEEN bounds when a bound contains a clock in a function call", () => {
    const sql = "SELECT id FROM reservations WHERE start_at BETWEEN COALESCE(datetime('now'), ?) AND datetime('now')";
    expect(unsafeSqlClocks(sql)).toHaveLength(2);
  });

  it.each([
    "SELECT id FROM jobs WHERE datetime(expires_at) < datetime('now', '+1 hour')",
    "SELECT id FROM jobs WHERE julianday(CURRENT_TIMESTAMP) >= julianday(expires_at)",
    "SELECT id FROM reservations WHERE datetime(start_at) < datetime('now')",
    "SELECT id FROM reservations WHERE datetime(start_at) < COALESCE(datetime('now'), datetime(?))",
    "SELECT id FROM reservations WHERE datetime(start_at) BETWEEN IFNULL(datetime(?), datetime('now')) AND datetime('now')",
    "SELECT id FROM reservations WHERE id = COALESCE((SELECT datetime('now') FROM reservations WHERE id = ?), ?)",
    "SELECT id FROM reservations WHERE id = (SELECT id FROM reservations WHERE datetime(start_at) < datetime('now'))",
    "SELECT id FROM reservations WHERE id = COALESCE(datetime(start_at) < datetime('now'), 0)",
    "SELECT id FROM reservations WHERE start_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    "SELECT id FROM reservations WHERE start_at < strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(datetime('now'), ?))",
    "SELECT id FROM reservations WHERE end_at > strftime('%Y-%m-%dT%H:%M:%fZ', NULLIF(datetime(start_at), datetime('now')))",
    "SELECT r.id FROM reservations AS r JOIN audit_logs a ON a.id = r.id WHERE (r.end_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
    "SELECT id FROM audit_logs WHERE strftime('%Y-%m-%dT%H:%M:%fZ', created_at) < strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    "SELECT id FROM reservations WHERE datetime(start_at) BETWEEN datetime(?) AND datetime()",
    "SELECT id FROM jobs WHERE date(expires_at) < date() AND time(expires_at) >= time()",
    "INSERT INTO reservations (start_at) VALUES (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))",
    "UPDATE jobs SET expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?",
    "UPDATE jobs SET expires_at = COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), ?) WHERE id = ?",
    "SELECT CAST(strftime('%s', 'now') AS INTEGER) AS now",
    "SELECT id FROM jobs /* CURRENT_TIMESTAMP */ -- datetime('now')"
  ])("allows normalized clocks or comments in %s", (sql) => {
    expect(unsafeSqlClocks(sql)).toEqual([]);
  });

  it("scopes the existing SQLite-format write exceptions to assignments", () => {
    const sql = "UPDATE reservations SET updated_at = CURRENT_TIMESTAMP WHERE updated_at <= CURRENT_TIMESTAMP";
    expect(unsafeSqlClocks(sql, "src/google/import-sync.ts")).toHaveLength(1);
    expect(unsafeSqlClocks(sql, "src/new-writer.ts")).toHaveLength(2);
  });

  it("checks interpolated SQL and skips TypeScript comments", () => {
    const source = [
      "// Example of a bug: WHERE expires_at < CURRENT_TIMESTAMP",
      "db.prepare(`SELECT id FROM jobs ${filter} AND expires_at < CURRENT_TIMESTAMP`);"
    ].join("\n");
    expect(sourceClockViolations("src/example.ts", source)).toEqual([
      "src/example.ts:2 SELECT id FROM jobs ? AND expires_at < CURRENT_TIMESTAMP"
    ]);
  });

  it.each(["datetime()", "date(/* implicit now */)", "time ( )", "'2026-06-01 10:30:00'"])(
    "scans SQL containing %s without an explicit clock keyword",
    (value) => {
      const source = "db.prepare(\"UPDATE reservations SET start_at = " + value + " WHERE id = ?\");";
      expect(sourceClockViolations("src/example.ts", source)).toHaveLength(1);
    }
  );

  it("checks SQL in src/**/*.ts for unnormalized clock comparisons and writes", () => {
    const files = readdirSync("src", { encoding: "utf8", recursive: true }).filter((file) => file.endsWith(".ts")).sort();
    const violations = files.flatMap((file) => {
      const srcFile = join("src", file);
      return sourceClockViolations(srcFile, readFileSync(srcFile, "utf8"));
    });
    expect(files.length).toBeGreaterThan(0);
    expect(violations).toEqual([]);
  });
});
