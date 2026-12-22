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

// SQLite quotes an identifier as "x", `x` or [x]; a quoted or unquoted qualifier may precede it.
const quotedIdentifier = "\"(?:\"\"|[^\"])*\"|`[^`]*`|\\[[^\\]]*\\]";
const identifier = `[a-z_]\\w*|${quotedIdentifier}`;
const bareIdentifier = (text: string) => text.toLowerCase().replace(/["`[\]]/g, "");
// A schema qualifier (main.t.col) does not change which column a name means.
// shortcut: a quoted name with a dot in it ("a.b") splits there; split outside quotes if one appears.
const nameParts = (text: string) => bareIdentifier(text).split(/\s*\.\s*/).slice(-2);
const sqlTableName = (text = "") => nameParts(text).at(-1) ?? "";
const callName = new RegExp(`^(?:${identifier})$`, "i");

// Keep parenthesized expressions and clock calls together when scanning operands.
const sqlTokens = (sql: string) => {
  const tokens: SqlToken[] = [];
  const levels = [tokens];
  const pattern = new RegExp([
    "--[^\\n]*", "/\\*[\\s\\S]*?\\*/", "'(?:''|[^'])*'",
    `(?:${identifier})(?:\\s*\\.\\s*(?:${identifier})){0,2}`,
    "[:@$]\\w+", "\\?\\d*", "\\d+(?:\\.\\d+)?", "<=|>=|<>|!=|==|\\S"
  ].join("|"), "gi");
  for (const { 0: text, index } of sql.matchAll(pattern)) {
    if (text.startsWith("--") || text.startsWith("/*")) continue;
    const level = levels.at(-1)!;
    const end = index + text.length;
    if (text === "(") {
      const previous = level.at(-1);
      const call = previous && !previous.args && callName.test(previous.text) && !queryKeyword.test(previous.text);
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
  if (!clockFunctions.test(bareIdentifier(text))) return undefined;
  const timeArg = args[bareIdentifier(text) === "strftime" ? 2 : 0];
  return timeArg ? clockOrigin(timeArg) : expression;
};

const normalizedFormat = (token: SqlToken) => {
  const { text, args } = ungroup(token);
  const name = bareIdentifier(text);
  if (!args || !clockFunctions.test(name)) return undefined;
  if (name !== "strftime") return name;
  const format = args[0]?.text;
  return format?.startsWith("'") ? "strftime:" + format : undefined;
};

// Timestamp columns are classified from the migrated schema. A column without a
// DB default holds canonical ISO from toIso(); a DEFAULT CURRENT_TIMESTAMP column
// can also hold 'YYYY-MM-DD HH:MM:SS' and is compared through datetime().
// The classification must hold for every writer, triggers included.
const timestampName = /(?:_at|_until)$|^resume_time_min$|^event_timestamp$/;
const notInstantColumns = new Set([
  "customer_visits.visited_at", // JST date key or UTC instant, see admin/operations.ts
  "store_business_hours.opens_at",
  "store_business_hours.closes_at",
  "_backfill_0030_visit_dates_backup.old_visited_at"
]);
const legacyWithoutDefault = new Set([
  "google_calendar_events.last_imported_at", // legacyClockWrites writes CURRENT_TIMESTAMP
  "google_calendar_events.google_updated_at", // provider strings, stored as received
  "google_calendar_event_history.google_updated_at",
  "google_calendar_import_jobs.resume_time_min"
]);
// The default never fires: every INSERT in src lists these columns with toIso() values,
// and no migration writes these two tables (see the tripwire test below).
const isoWithLegacyDefault = new Map([
  ["rate_limit_events", ["occurred_at"]],
  ["google_calendar_import_jobs", ["next_run_at"]]
]);
// A table name as SQL may write it: quoted ("t", `t`, [t]) or schema-qualified (main.t).
const tableNamePattern = (table: string) => `(?:["\`\\[]?\\w+["\`\\]]?\\s*\\.\\s*)?["\`\\[]?${table}\\b["\`\\]]?`;

type TimestampKind = "iso" | "legacy" | "not_instant";
const schemaColumns = (() => {
  const { sqlite } = createMigratedSqliteD1();
  const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];
  const columns = new Map(tables.map(({ name: table }) => [table, new Map(
    (sqlite.prepare("SELECT name, type, dflt_value FROM pragma_table_xinfo(?)").all(table) as {
      name: string; type: string; dflt_value: string | null;
    }[]).map(({ name, type, dflt_value }) => [name, { type, hasDefault: dflt_value !== null }])
  )]));
  sqlite.close();
  return columns;
})();
const timestampColumns = new Map([...schemaColumns].map(([table, columns]) => [table, new Map(
  [...columns].filter(([name, { type }]) => type.toUpperCase() === "TEXT" && timestampName.test(name))
    .map(([name, { hasDefault }]): [string, TimestampKind] => {
      const key = `${table}.${name}`;
      if (notInstantColumns.has(key)) return [name, "not_instant"];
      const promoted = isoWithLegacyDefault.get(table)?.includes(name);
      return [name, !promoted && (hasDefault || legacyWithoutDefault.has(key)) ? "legacy" : "iso"];
    })
)]));
const isoColumns = new Map([...timestampColumns].map(([table, columns]) =>
  [table, [...columns].filter(([, kind]) => kind === "iso").map(([name]) => name)]));

const tableReferences = (tokens: SqlToken[]) => tokens.flatMap(({ text }, index) => {
  if (!/^(?:FROM|JOIN|UPDATE)$/i.test(text)) return [];
  const table = sqlTableName(tokens[index + 1]?.text);
  if (!table) return [];
  const alias = tokens[index + 2];
  const qualifier = alias && /^as$/i.test(alias.text) ? tokens[index + 3] : alias;
  // A quoted keyword ("order") is an identifier, so the keyword test reads the raw token.
  return [{ table, qualifier: qualifier && !queryKeyword.test(qualifier.text) ? bareIdentifier(qualifier.text) : table }];
});

const hasCompatibleFormat = (token: SqlToken, format: string, tables: ReturnType<typeof tableReferences>) => {
  if (normalizedFormat(token) === format) return true;
  if (format !== isoFormat) return false;
  const reference = ungroup(token);
  if (reference.args) return false;
  const parts = nameParts(reference.text);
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
      if (word === "SELECT" || word === "VALUES" || word === "SET" || word === "DEFAULT") {
        assigning = word === "SET";
        // A column DEFAULT is a write by every INSERT that omits the column.
        writing = assigning || inserting || inheritedWrite || word === "DEFAULT";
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

type Scope = ReturnType<typeof tableReferences>;
type Operand = { kind: TimestampKind | "bound" | "iso_clock" | "datetime" | "clock"; name: string };
const boundParameter = /^(?:\?\d*|[:@$][a-z_]\w*)$/i;
const sqlFragment = "__sql_fragment__";

const columnKind = (text: string, scopes: Scope[]): Operand | undefined => {
  const parts = nameParts(text);
  const column = parts.at(-1)!;
  if (!timestampName.test(column)) return undefined;
  const lookup = (table: string) => schemaColumns.get(table)?.has(column)
    ? { kind: timestampColumns.get(table)?.get(column) ?? "not_instant", name: `${table}.${column}` }
    : undefined;
  if (parts.length === 2 && ["excluded", sqlFragment].includes(parts[0])) return undefined;
  for (const scope of scopes) {
    const tables = new Set(scope.filter(({ table, qualifier }) => parts.length === 1
      ? schemaColumns.get(table)?.has(column) : parts[0] === qualifier || parts[0] === table).map(({ table }) => table));
    if (tables.size === 1) return lookup([...tables][0]);
    if (tables.size > 1) break;
  }
  if (parts.length === 2 && schemaColumns.has(parts[0])) return lookup(parts[0]);
  const kinds = new Set([...timestampColumns.values()].flatMap((columns) => columns.get(column) ?? []));
  // An unresolved timestamp column is treated as legacy unless every table agrees.
  return { kind: kinds.size === 1 ? [...kinds][0] : "legacy", name: column };
};

const timestampOperand = (token: SqlToken | undefined, scopes: Scope[]): Operand | undefined => {
  if (!token) return undefined;
  const expression = ungroup(token);
  const { text, args } = expression;
  if (!args) return boundParameter.test(text) ? { kind: "bound", name: text } : columnKind(text, scopes);
  const format = normalizedFormat(expression);
  if (!format) return undefined;
  if (format === isoFormat) return { kind: "iso_clock", name: format };
  return { kind: format === "datetime" ? "datetime" : "clock", name: format };
};

// Legacy columns that only their DEFAULT ever writes: every row has one format, so
// rows of the same column may be compared as they are (spec 016 data-model.md).
const DEFAULT_ONLY_LEGACY = new Set(["notification_jobs.created_at", "google_calendar_import_jobs.created_at"]);

// Bound parameters are canonical ISO from toIso(). Each comparison must compare one format.
const comparisonProblem = (left?: Operand, right?: Operand) => {
  for (const [a, b] of [[left, right], [right, left]]) {
    if (!a || !b) continue;
    if (a.kind === "legacy" && ["bound", "iso_clock", "datetime", "clock", "iso"].includes(b.kind)) return `${a.name} needs datetime() on both sides`;
    if (a.kind === "legacy" && b.kind === "legacy" && (a.name !== b.name || !DEFAULT_ONLY_LEGACY.has(a.name))) {
      return `${a.name} and ${b.name} need datetime() on both sides`;
    }
    if (a.kind === "iso" && (b.kind === "datetime" || b.kind === "clock")) return `${a.name} is ISO, not ${b.name}`;
    if (a.kind === "datetime" && (b.kind === "bound" || b.kind === "iso_clock")) return `datetime() result compared with ISO ${b.name}`;
    if (a.kind === "clock" && (b.kind === "bound" || b.kind === "iso_clock")) return `${a.name}() result compared with ISO ${b.name}`;
    if ((a.kind === "datetime" || a.kind === "clock") && b.kind === "clock" && a.name !== b.name) return `${a.name} compared with ${b.name}`;
  }
  return undefined;
};

const unsafeTimestampComparisons = (sql: string) => {
  const unsafe: string[] = [];
  // NEW/OLD in a trigger and the columns of CREATE TABLE belong to the named table.
  let statementScope: Scope = [];
  let inTrigger = false;
  let caseDepth = 0;
  const scan = (tokens: SqlToken[], outer: Scope[], top: boolean) => {
    const local = tableReferences(tokens);
    for (const [index, token] of tokens.entries()) {
      const word = token.text.toUpperCase();
      if (top && word === "TRIGGER" && /^(?:CREATE|TEMP|TEMPORARY)$/i.test(tokens[index - 1]?.text ?? "")) {
        const table = sqlTableName(tokens[tokens.findIndex(({ text }, at) => at > index && /^ON$/i.test(text)) + 1]?.text);
        statementScope = [{ table, qualifier: "new" }, { table, qualifier: "old" }];
        inTrigger = true;
      }
      if (top && word === "TABLE" && tokens[index - 1]?.text.toUpperCase() === "CREATE") {
        const table = sqlTableName(tokens.slice(index + 1).find(({ text }) => !/^(?:IF|NOT|EXISTS)$/i.test(text))?.text);
        statementScope = [{ table, qualifier: table }];
      }
      if (top && word === "CASE") caseDepth++;
      if (top && word === "END" && caseDepth > 0) caseDepth--;
      else if (top && (word === "END" || (word === ";" && !inTrigger))) {
        statementScope = [];
        inTrigger = false;
      }
      const scopes = [...(local.length ? [local] : []), ...outer, statementScope];
      const pairs: [SqlToken | undefined, SqlToken | undefined][] = /^(?:<=|>=|<|>)$/.test(token.text)
        ? [[tokens[index - 1], tokens[index + 1]]]
        : word === "BETWEEN" && tokens[index + 2]?.text.toUpperCase() === "AND"
          ? [tokens[index - 1]?.text.toUpperCase() === "NOT" ? index - 2 : index - 1].flatMap((subject) =>
            [[tokens[subject], tokens[index + 1]], [tokens[subject], tokens[index + 3]]] as [SqlToken, SqlToken][])
          : [];
      for (const [left, right] of pairs) {
        const problem = comparisonProblem(timestampOperand(left, scopes), timestampOperand(right, scopes));
        if (problem) unsafe.push(`${problem}: ${compactSql(sql.slice((left ?? token).index, (right ?? token).end))}`);
      }
      if (token.args) scan(token.args, [...(local.length ? [local] : []), ...outer, statementScope], false);
    }
  };
  scan(sqlTokens(sql), [], true);
  return unsafe;
};

// The legacy DEFAULT of a promoted column must never fire.
const insertsMissingIsoColumns = (sql: string) => [...isoWithLegacyDefault].flatMap(([table, columns]) =>
  [...sql.matchAll(new RegExp(`\\bINTO\\s+${tableNamePattern(table)}\\s*(\\([^)]*\\))?`, "gi"))].flatMap(([, list = ""]) =>
    columns.filter((column) => !new RegExp(`\\b${column}\\b`, "i").test(list))
      .map((column) => `INSERT INTO ${table} omits ${column}`)));

// Rows of DEFAULT_ONLY_LEGACY tables share one format only while the DEFAULT is the sole writer.
// A fragment standing for a table or column name is reported too: it cannot be shown safe.
const writesDefaultOnlyColumn = (sql: string) => {
  const targets = new Map([...DEFAULT_ONLY_LEGACY].map((key) => key.split(".") as [string, string]).concat([[sqlFragment, "created_at"]]));
  const found: string[] = [];
  // SQLite also reads a 'quoted' word as a name where only a name can stand, as in a column list.
  const name = (token?: SqlToken) => (token ? nameParts(token.text.replace(/^'(.*)'$/, "$1")).at(-1)! : "");
  const hits = (table: string, column: SqlToken) => targets.get(table) !== undefined
    && [column, ...(column.args ?? [])].some((token) => [targets.get(table), sqlFragment].includes(name(token)));
  const scan = (tokens: SqlToken[]) => {
    let insertInto = "";
    for (const [index, token] of tokens.entries()) {
      const word = token.args ? "" : token.text.toUpperCase();
      const next = (offset: number) => tokens[index + offset];
      const nextWord = (offset: number) => (next(offset)?.args ? "" : next(offset)?.text.toUpperCase());
      if (word === ";") insertInto = "";
      if (word === "INTO" && tokens.slice(Math.max(0, index - 3), index).some(({ text, args }) => !args && /^(?:INSERT|REPLACE)$/i.test(text))) {
        insertInto = name(next(1));
        // sqlTokens folds "name (" into one call token whose args are the column list; a
        // qualified name or an alias is followed by the list as a separate group.
        const at = nextWord(2) === "AS" ? 3 : 1;
        const list = next(at)?.args ?? (next(at + 1)?.text === "(" ? next(at + 1).args : undefined);
        if (targets.has(insertInto) && nextWord(at + 1) !== "DEFAULT" && (!list || list.some((column) => hits(insertInto, column)))) {
          found.push(`INSERT INTO ${insertInto} writes ${targets.get(insertInto)}`);
        }
      }
      if (word === "RENAME" && nextWord(1) === "TO" && targets.has(name(next(2)))) {
        found.push(`RENAME TO ${name(next(2))} rebuilds the table; its created_at must come from the DEFAULT`);
      }
      if (word === "UPDATE" && nextWord(-1) !== "ON") {
        const upsert = nextWord(-1) === "DO";
        const start = upsert || nextWord(1) !== "OR" ? 1 : 3;
        const table = upsert ? insertInto : name(next(start));
        // INDEXED BY / NOT INDEXED and an alias may sit between the table and SET.
        const set = upsert ? index + 1 : tokens.findIndex(({ text, args }, at) => at > index + start && !args && /^(?:SET|;)$/i.test(text));
        if (set !== undefined && tokens[set]?.text.toUpperCase() === "SET" && targets.has(table)) {
          for (let at = set + 1; at < tokens.length && !/^(?:WHERE|FROM|RETURNING|;)$/i.test(tokens[at].text); at++) {
            if (/^(?:SET|,)$/i.test(tokens[at - 1].text) && (tokens[at + 1]?.text === "=" || name(tokens[at]) === sqlFragment) && hits(table, tokens[at])) {
              found.push(`UPDATE ${table} writes ${targets.get(table)}`);
            }
          }
        }
      }
      if (token.args) scan(token.args);
    }
  };
  scan(sqlTokens(sql));
  return found;
};

// shortcut: each string literal or template is read alone, so SQL joined with + is not checked as one
// statement; fold the concatenation here if src ever builds SQL that way.
const sourceSqlStrings = (file: string, text: string) => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const strings: { line: number; sql: string }[] = [];
  const visit = (node: ts.Node) => {
    const sql = ts.isStringLiteralLike(node) ? node.text : ts.isTemplateExpression(node)
      ? node.head.text + node.templateSpans.map(({ literal }) => `${sqlFragment}${literal.text}`).join("") : undefined;
    if (sql !== undefined) strings.push({ line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, sql });
    ts.forEachChild(node, visit);
  };
  visit(source);
  return strings;
};

const sourceClockViolations = (file: string, text: string) => {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const violations: string[] = [];
  const visit = (node: ts.Node) => {
    const sql = ts.isStringLiteralLike(node) ? node.text : ts.isTemplateExpression(node)
      ? node.head.text + node.templateSpans.map(({ literal }) => `?${literal.text}`).join("")
      : "";
    const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
    if (/\b(?:CURRENT_TIMESTAMP|datetime|date|time|julianday|unixepoch|strftime)\b|['"]now['"]|['"]\d{4}-\d\d-\d\d /i.test(sql)) {
      violations.push(...unsafeSqlClocks(sql, file).map((problem) => `${file}:${line + 1} ${problem}`));
    }
    // Interpolations become an identifier so they are never mistaken for bound values.
    const fragments = ts.isTemplateExpression(node)
      ? node.head.text + node.templateSpans.map(({ literal }) => `${sqlFragment}${literal.text}`).join("")
      : sql;
    if (/[<>]|\bBETWEEN\b|\bINTO\b/i.test(fragments)) {
      violations.push(...[...unsafeTimestampComparisons(fragments), ...insertsMissingIsoColumns(fragments)]
        .map((problem) => `${file}:${line + 1} ${problem}`));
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
    "UPDATE reservations SET start_at = time()",
    'SELECT id FROM jobs WHERE expires_at < "datetime"()'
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
    "SELECT id FROM reservations WHERE start_at < \"strftime\"('%Y-%m-%dT%H:%M:%fZ', 'now')",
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

  it.each([
    "SELECT COUNT(*) FROM notification_jobs WHERE status = 'dead' AND updated_at >= ?",
    "SELECT id FROM audit_logs a WHERE a.created_at >= :since",
    "SELECT id FROM google_calendar_events WHERE last_seen_at >= datetime(?, 'unixepoch')",
    "SELECT id FROM notification_jobs WHERE datetime(updated_at) >= ?",
    "SELECT id FROM notification_jobs WHERE datetime(updated_at) >= julianday(?)",
    "SELECT id FROM reservations WHERE start_at < datetime(?)",
    "SELECT id FROM notification_jobs n JOIN reservations r ON r.id = n.reservation_id WHERE n.updated_at > r.start_at",
    "SELECT id FROM notification_jobs n JOIN reservations r ON r.id = n.reservation_id WHERE n.created_at < r.updated_at",
    "SELECT id FROM jobs WHERE updated_at <= ?",
    "SELECT 1 FROM notification_jobs n JOIN notification_jobs m ON m.id = ? WHERE n.updated_at > m.updated_at",
    "SELECT id FROM idempotency_keys WHERE julianday(updated_at) >= ?",
    "CREATE TRIGGER t BEFORE INSERT ON reservations WHEN EXISTS (SELECT 1 FROM audit_logs a WHERE a.created_at > NEW.start_at) BEGIN SELECT RAISE(ABORT, 'x'); END;",
    'SELECT id FROM audit_logs WHERE "created_at" >= ?',
    "SELECT id FROM audit_logs WHERE `created_at` >= ?",
    "SELECT id FROM audit_logs WHERE [created_at] >= ?",
    'SELECT id FROM audit_logs a WHERE a."created_at" >= :since',
    'SELECT id FROM audit_logs a WHERE "a"."created_at" >= :since',
    "SELECT id FROM audit_logs a WHERE a.[created_at] >= :since",
    'SELECT id FROM reservations WHERE "start_at" < datetime(\'now\')',
    'SELECT id FROM "audit_logs" a WHERE "a"."created_at" >= ?',
    'SELECT id FROM "main"."audit_logs" AS a WHERE a.created_at >= ?',
    'SELECT id FROM "notification_jobs" n JOIN "reservations" r ON r.id = n.reservation_id WHERE n."updated_at" > r."start_at"',
    "CREATE TRIGGER t BEFORE UPDATE ON \"notification_jobs\" WHEN NEW.\"locked_until\" > OLD.\"updated_at\" BEGIN SELECT RAISE(ABORT, 'x'); END;",
    'SELECT id FROM audit_logs WHERE ? <= "audit_logs".created_at',
    'SELECT id FROM audit_logs WHERE ? <= "main".audit_logs.created_at',
    'SELECT id FROM audit_logs WHERE "main"."audit_logs"."created_at" >= ?',
    'SELECT id FROM audit_logs WHERE created_at >= "datetime"(?)',
    'SELECT id FROM reservations WHERE start_at < "datetime"(?)',
    'SELECT id FROM audit_logs WHERE "datetime"(created_at) >= ?'
  ])("flags a timestamp comparison that mixes formats in %s", (sql) => {
    expect(unsafeTimestampComparisons(sql)).toHaveLength(1);
  });

  it.each([
    "SELECT id FROM reservations AS \"order\" WHERE \"order\".\"start_at\" > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    'SELECT 1 FROM notification_jobs AS "order" JOIN notification_jobs n ON n.id = ? WHERE "order"."created_at" > n.created_at',
    'SELECT 1 FROM "main"."notification_jobs" AS n JOIN [main].[notification_jobs] AS m ON m.id = ? WHERE n.created_at > m.created_at'
  ])("resolves a quoted keyword alias in %s", (sql) => {
    expect(unsafeSqlClocks(sql)).toEqual([]);
    expect(unsafeTimestampComparisons(sql)).toEqual([]);
  });

  it("checks both BETWEEN bounds on a quoted legacy column", () => {
    expect(unsafeTimestampComparisons('SELECT id FROM audit_logs WHERE "created_at" BETWEEN ? AND ?')).toHaveLength(2);
  });

  it("checks both BETWEEN bounds on a legacy column", () => {
    expect(unsafeTimestampComparisons("SELECT id FROM audit_logs WHERE created_at BETWEEN ? AND ?")).toHaveLength(2);
  });

  it.each([
    "SELECT id FROM notification_jobs WHERE status = 'dead' AND datetime(updated_at) >= datetime(?)",
    "SELECT id FROM google_calendar_events WHERE datetime(last_seen_at) >= datetime(?, 'unixepoch')",
    "SELECT id FROM audit_logs ORDER BY julianday(created_at) DESC",
    "SELECT id FROM audit_logs WHERE julianday(created_at) < julianday(?)",
    "SELECT id FROM reservations WHERE start_at < ? AND end_at > ?",
    "SELECT id FROM reservations WHERE start_at BETWEEN ? AND strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
    "SELECT id FROM rate_limit_events WHERE action = ? AND occurred_at >= ?",
    "SELECT id FROM notification_jobs WHERE locked_until < ? AND attempts < ?",
    "SELECT 1 FROM notification_jobs newer JOIN notification_jobs eligible ON eligible.id = ? WHERE newer.created_at > eligible.created_at",
    "SELECT id FROM notification_jobs WHERE updated_at = ?",
    "SELECT id FROM customer_visits WHERE CASE WHEN length(visited_at) = 10 THEN visited_at <= date(?) ELSE visited_at < ? END",
    "SELECT id FROM jobs WHERE attempts < ?",
    'SELECT id FROM audit_logs WHERE datetime("created_at") >= datetime(?)',
    'SELECT id FROM reservations WHERE "start_at" < ? AND "end_at" > ?',
    'SELECT id FROM "reservations" r WHERE r."start_at" < strftime(\'%Y-%m-%dT%H:%M:%fZ\', \'now\')',
    'SELECT 1 FROM "notification_jobs" newer JOIN "notification_jobs" eligible ON eligible.id = ? WHERE "newer"."created_at" > "eligible"."created_at"',
    "SELECT id FROM notification_jobs WHERE __sql_fragment__.created_at < created_at",
    "CREATE TABLE x (id TEXT PRIMARY KEY, start_at TEXT NOT NULL, end_at TEXT NOT NULL, CHECK (start_at < end_at))",
    'SELECT id FROM audit_logs WHERE "datetime"(created_at) >= "datetime"(?)',
    'SELECT id FROM reservations WHERE start_at < "strftime"(\'%Y-%m-%dT%H:%M:%fZ\', \'now\')',
    "CREATE TRIGGER t BEFORE INSERT ON reservations WHEN EXISTS (SELECT 1 FROM store_closures c WHERE c.starts_at < NEW.end_at AND c.ends_at > NEW.start_at) BEGIN SELECT RAISE(ABORT, 'x'); END;"
  ])("allows a timestamp comparison in one format in %s", (sql) => {
    expect(unsafeTimestampComparisons(sql)).toEqual([]);
  });

  it("requires INSERTs to supply columns whose legacy DEFAULT must not fire", () => {
    expect(insertsMissingIsoColumns("INSERT INTO rate_limit_events (id, action, rate_limit_key) VALUES (?, ?, ?)"))
      .toEqual(["INSERT INTO rate_limit_events omits occurred_at"]);
    expect(insertsMissingIsoColumns("INSERT INTO google_calendar_import_jobs (id, status) VALUES (?, ?)"))
      .toEqual(["INSERT INTO google_calendar_import_jobs omits next_run_at"]);
    expect(insertsMissingIsoColumns("INSERT INTO calendar_sync_jobs (id, status) VALUES (?, ?)")).toEqual([]);
    expect(insertsMissingIsoColumns("INSERT OR IGNORE INTO google_calendar_import_jobs (id, next_run_at) VALUES (?, ?)")).toEqual([]);
    expect(insertsMissingIsoColumns("INSERT INTO audit_logs (id, action) VALUES (?, ?)")).toEqual([]);
    expect(insertsMissingIsoColumns('INSERT INTO "rate_limit_events" ("id", "action") VALUES (?, ?)'))
      .toEqual(["INSERT INTO rate_limit_events omits occurred_at"]);
    expect(insertsMissingIsoColumns("INSERT INTO main.rate_limit_events (id) VALUES (?)"))
      .toEqual(["INSERT INTO rate_limit_events omits occurred_at"]);
    expect(insertsMissingIsoColumns("INSERT INTO [google_calendar_import_jobs] (id) VALUES (?)"))
      .toEqual(["INSERT INTO google_calendar_import_jobs omits next_run_at"]);
    expect(insertsMissingIsoColumns('INSERT INTO "rate_limit_events" ("id", "occurred_at") VALUES (?, ?)')).toEqual([]);
    expect(insertsMissingIsoColumns("INSERT INTO rate_limit_events_archive (id) VALUES (?)")).toEqual([]);
  });

  it("starts a trigger scope only at CREATE TRIGGER", () => {
    // Read as a trigger, DROP TRIGGER would keep the next CREATE TABLE in scope past its ';'
    // and resolve the later updated_at to that table's ISO column instead of flagging it.
    expect(unsafeTimestampComparisons(
      "DROP TRIGGER IF EXISTS t; CREATE TABLE IF NOT EXISTS reservation_change_operations (id TEXT); SELECT 1 WHERE updated_at < ?"
    )).toHaveLength(1);
  });

  it("flags non-ISO clock defaults and allows the ISO default", () => {
    expect(unsafeSqlClocks("CREATE TABLE x (a TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)")).toHaveLength(1);
    expect(unsafeSqlClocks("CREATE TABLE x (a TEXT NOT NULL DEFAULT (datetime('now')))")).toHaveLength(1);
    expect(unsafeSqlClocks("CREATE TABLE x (a TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), b TEXT DEFAULT 'x')"))
      .toEqual([]);
  });

  it("classifies every override against the migrated schema", () => {
    const kind = (key: string) => {
      const [table, column] = key.split(".");
      return timestampColumns.get(table)?.get(column);
    };
    for (const key of notInstantColumns) expect(kind(key), key).toBe("not_instant");
    for (const key of legacyWithoutDefault) expect(kind(key), key).toBe("legacy");
    for (const [table, columns] of isoWithLegacyDefault) {
      for (const column of columns) {
        expect(schemaColumns.get(table)?.get(column)?.hasDefault, `${table}.${column}`).toBe(true);
        expect(kind(`${table}.${column}`)).toBe("iso");
      }
    }
    expect(isoColumns.get("reservations")).toEqual(expect.arrayContaining(["start_at", "end_at", "pending_expires_at"]));
    expect(kind("audit_logs.created_at")).toBe("legacy");
  });

  it("keeps calendar_sync_jobs.available_at legacy because migration 0060 copies CURRENT_TIMESTAMP into it", () => {
    expect(timestampColumns.get("calendar_sync_jobs")?.get("available_at")).toBe("legacy");
    expect(timestampColumns.get("notification_jobs")?.get("available_at")).toBe("legacy");
  });

  it("has no migration that writes the tables whose legacy default is promoted to ISO", () => {
    const writesTable = (sql: string, table: string) =>
      new RegExp(`\\b(?:INSERT\\s+(?:OR\\s+\\w+\\s+)?INTO|REPLACE\\s+INTO|UPDATE)\\s+${tableNamePattern(table)}`, "i").test(sql);
    expect(writesTable('INSERT INTO "rate_limit_events" (id) VALUES (1)', "rate_limit_events")).toBe(true);
    expect(writesTable("UPDATE [rate_limit_events] SET occurred_at = 1", "rate_limit_events")).toBe(true);
    expect(writesTable("INSERT INTO main.rate_limit_events (id) VALUES (1)", "rate_limit_events")).toBe(true);
    expect(writesTable("SELECT * FROM rate_limit_events", "rate_limit_events")).toBe(false);
    const tables = [...isoWithLegacyDefault.keys()];
    const writers = readdirSync("migrations").filter((file) => /^\d{4}_.*\.sql$/.test(file)).flatMap((file) => {
      const sql = readFileSync(join("migrations", file), "utf8");
      return tables.filter((table) => writesTable(sql, table)).map((table) => `${file} writes ${table}`);
    });
    expect(writers).toEqual([]);
  });

  it.each([
    "INSERT INTO notification_jobs (id, created_at) VALUES (?, ?)",
    'INSERT OR IGNORE INTO "notification_jobs" ("id", "created_at") VALUES (?, ?)',
    "INSERT INTO main.google_calendar_import_jobs (id, `created_at`) VALUES (?, ?)",
    "REPLACE INTO notification_jobs ([created_at]) VALUES (?)",
    "INSERT INTO notification_jobs VALUES (?, ?)",
    "INSERT INTO notification_jobs SELECT * FROM notification_jobs_old",
    "INSERT INTO notification_jobs (id, ${cols}) VALUES (?, ?)".replace("${cols}", sqlFragment),
    "UPDATE notification_jobs SET created_at = ? WHERE id = ?",
    "UPDATE notification_jobs SET status = ?,\n  created_at = datetime('now')\nWHERE id = ?",
    'UPDATE OR REPLACE "notification_jobs" AS n SET n."created_at" = ? WHERE id = ?',
    "UPDATE google_calendar_import_jobs j SET status = ?, [j].[created_at] = ?",
    "UPDATE notification_jobs SET (status, created_at) = (?, ?)",
    `UPDATE notification_jobs SET ${sqlFragment} WHERE id = ?`,
    "INSERT INTO notification_jobs (id) VALUES (?) ON CONFLICT(id) DO UPDATE SET created_at = excluded.created_at",
    "INSERT INTO google_calendar_import_jobs (id) VALUES (?) ON CONFLICT(id) DO UPDATE SET status = ?, `created_at` = ?",
    "CREATE TRIGGER t AFTER INSERT ON x BEGIN UPDATE notification_jobs SET created_at = NEW.at; END;",
    "ALTER TABLE notification_jobs_new RENAME TO notification_jobs",
    "INSERT INTO main.notification_jobs (id, created_at) VALUES (?, ?)",
    "INSERT INTO main.notification_jobs (id, 'created_at') VALUES (?, ?)",
    "INSERT INTO notification_jobs ('created_at') VALUES (?)",
    'INSERT INTO "main".notification_jobs (created_at) VALUES (?)',
    "INSERT INTO notification_jobs AS j (id, created_at) VALUES (?, ?)",
    'INSERT INTO "notification_jobs" AS j ("id", "created_at") VALUES (?, ?)',
    `INSERT INTO ${sqlFragment} (id, created_at) VALUES (?, ?)`,
    `INSERT INTO ${sqlFragment} (id, ${sqlFragment}) VALUES (?, ?)`,
    `INSERT INTO ${sqlFragment} VALUES (?, ?)`,
    `UPDATE ${sqlFragment} SET created_at = ? WHERE id = ?`,
    'UPDATE "main".notification_jobs SET created_at = ?',
    "UPDATE notification_jobs INDEXED BY idx_notification_jobs_status_available SET created_at = ?",
    "UPDATE notification_jobs AS n NOT INDEXED SET created_at = ?",
    "UPDATE OR REPLACE notification_jobs INDEXED BY idx SET created_at = ?"
  ])("flags a write of a default-only created_at in %s", (sql) => {
    expect(writesDefaultOnlyColumn(sql)).toHaveLength(1);
  });

  it.each([
    "INSERT INTO notification_jobs (id, status) VALUES (?, ?)",
    "INSERT INTO notification_jobs DEFAULT VALUES",
    "INSERT INTO google_calendar_import_jobs (id, next_run_at) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET next_run_at = ?",
    "INSERT INTO notification_logs (id, created_at) VALUES (?, ?)",
    "INSERT INTO audit_logs SELECT * FROM audit_logs_old",
    "UPDATE notification_jobs SET status = ?, updated_at = ? WHERE created_at < ?",
    "UPDATE notification_jobs SET status = (SELECT created_at FROM notification_jobs WHERE id = ?) WHERE id = ?",
    "UPDATE notification_jobs SET payload_json = replace(payload_json, 'created_at = ', '') WHERE id = ?",
    "UPDATE reservations SET created_at = ? WHERE id = ?",
    "UPDATE notification_jobs SET status = ? RETURNING created_at",
    "INSERT INTO notification_jobs (id) VALUES ('created_at')",
    "UPDATE notification_jobs SET status = 'created_at' WHERE id = ?",
    "SELECT created_at FROM notification_jobs WHERE id = ?",
    "CREATE TRIGGER t AFTER UPDATE OF created_at ON notification_jobs BEGIN SELECT 1; END;",
    "CREATE TABLE x (j TEXT REFERENCES notification_jobs(id) ON UPDATE SET NULL)",
    "ALTER TABLE notification_jobs ADD COLUMN extra TEXT",
    "-- INSERT INTO notification_jobs (created_at) VALUES (?)\nSELECT 1",
    'INSERT INTO "notification_jobs" ("id", "status") VALUES (?, ?)',
    "INSERT INTO main.notification_jobs (id, status) VALUES (?, ?)",
    'INSERT INTO "main".notification_jobs (id) VALUES (?)',
    "INSERT INTO notification_jobs AS j (id, status) VALUES (?, ?)",
    "INSERT INTO notification_jobs AS j DEFAULT VALUES",
    `INSERT INTO ${sqlFragment} (id, status) VALUES (?, ?)`,
    `UPDATE ${sqlFragment} SET status = ? WHERE id = ?`,
    "UPDATE notification_jobs INDEXED BY idx SET status = ? WHERE created_at < ?"
  ])("allows SQL that leaves a default-only created_at to its DEFAULT in %s", (sql) => {
    expect(writesDefaultOnlyColumn(sql)).toEqual([]);
  });

  it("writes notification_jobs.created_at and google_calendar_import_jobs.created_at only through their DEFAULT", { timeout: 20_000 }, () => {
    const sourceFiles = ["src", "scripts"].flatMap((directory) =>
      readdirSync(directory, { encoding: "utf8", recursive: true })
        .filter((file) => /\.(?:[cm]?js|ts)$/.test(file))
        .map((file) => join(directory, file))
    ).sort();
    const migrationFiles = readdirSync("migrations").filter((file) => /^\d{4}_.*\.sql$/.test(file));
    const sourceWriters = sourceFiles.flatMap((path) =>
      sourceSqlStrings(path, readFileSync(path, "utf8"))
        .flatMap(({ line, sql }) => writesDefaultOnlyColumn(sql).map((problem) => `${path}:${line} ${problem}`))
    );
    const migrationWriters = migrationFiles.flatMap((file) =>
      writesDefaultOnlyColumn(readFileSync(join("migrations", file), "utf8")).map((problem) => `${file} ${problem}`));
    expect(sourceFiles.length).toBeGreaterThan(0);
    expect(migrationFiles.length).toBeGreaterThan(0);
    expect([...sourceWriters, ...migrationWriters]).toEqual([]);
  });

  it("checks migrations after 0064 for clock writes and mixed-format comparisons", () => {
    const files = readdirSync("migrations").filter((file) => /^\d{4}_.*\.sql$/.test(file) && Number(file.slice(0, 4)) > 64);
    const violations = files.flatMap((file) => {
      const sql = readFileSync(join("migrations", file), "utf8");
      return [...unsafeSqlClocks(sql), ...unsafeTimestampComparisons(sql)].map((problem) => `${file} ${problem}`);
    });
    expect(violations).toEqual([]);
  });

  it("checks SQL in src/**/*.ts for unnormalized clocks, mixed-format comparisons and writes", { timeout: 20_000 }, () => {
    const files = readdirSync("src", { encoding: "utf8", recursive: true }).filter((file) => file.endsWith(".ts")).sort();
    const violations = files.flatMap((file) => {
      const srcFile = join("src", file);
      return sourceClockViolations(srcFile, readFileSync(srcFile, "utf8"));
    });
    expect(files.length).toBeGreaterThan(0);
    expect(violations).toEqual([]);
  });
});

describe("reservation menu consistency", () => {
  // 0066 only checks reservation_services rows, so a writer of reservations.service_id has to write
  // the list in the same file (the same batch) or the guard would reject the next menu write.
  // shortcut: a per-file regex over SQL text, so an unrelated list write in the same file passes it,
  // and a WHERE inside a subselect in SET ends the scan early; the menu-change tests and
  // test/db-integrity-triggers.worker.test.ts cover the real batches.
  const serviceIdWrite = new RegExp(
    `\\bINSERT\\s+(?:OR\\s+\\w+\\s+)?INTO\\s+${tableNamePattern("reservations")}` +
      `|\\bUPDATE\\s+(?:OR\\s+\\w+\\s+)?${tableNamePattern("reservations")}(?:\\s+(?:AS\\s+)?\\w+)?\\s+SET\\b` +
      "(?:(?!\\bWHERE\\b)[\\s\\S])*?(?<![\\w.])[\"`\\[]?service_id[\"`\\]]?\\s*=",
    "i"
  );
  const listWrite = new RegExp(`\\bINSERT\\s+(?:OR\\s+\\w+\\s+)?INTO\\s+${tableNamePattern("reservation_services")}`, "i");

  it("reads quoted and schema-qualified writers of the menu", () => {
    for (const sql of [
      "UPDATE main.reservations SET service_id = ? WHERE id = ?",
      'INSERT INTO "reservations" (id, service_id) VALUES (?, ?)',
      "UPDATE [reservations] AS r SET status = ?, service_id = ? WHERE r.id = ?",
      'UPDATE reservations SET "service_id" = ? WHERE id = ?'
    ]) {
      expect(serviceIdWrite.test(sql)).toBe(true);
    }
    expect(serviceIdWrite.test("UPDATE reservations SET status = ? WHERE service_id = ?")).toBe(false);
    expect(serviceIdWrite.test("INSERT INTO reservation_services (reservation_id) VALUES (?)")).toBe(false);
    expect(listWrite.test('INSERT INTO main."reservation_services" (reservation_id) VALUES (?)')).toBe(true);
  });

  it("writes reservations.service_id only in files that also write reservation_services", () => {
    const files = readdirSync("src", { encoding: "utf8", recursive: true }).filter((file) => file.endsWith(".ts")).sort();
    const unpaired = files.flatMap((file) => {
      const text = readFileSync(join("src", file), "utf8");
      return serviceIdWrite.test(text) && !listWrite.test(text) ? [`src/${file}`] : [];
    });
    expect(files.length).toBeGreaterThan(0);
    expect(unpaired).toEqual([]);
  });
});
