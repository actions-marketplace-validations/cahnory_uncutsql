// The probe catalog: every syntax form of an engine, each with example statements that the engine
// accepts. A form is covered when the dialect parses all of its probes, partial when it parses
// some, and missing when it parses none.

/** One syntax form: a statement, a clause, an option or one alternative of a rule. */
export interface Item {
  /** PostgreSQL: SQL run on the admin database after each probe, for cluster-wide objects. */
  readonly cleanup?: string;
  /** What the form is, as the engine documentation names it (`CREATE TABLE … STRICT`). */
  readonly form: string;
  readonly note?: string;
  /**
   * The setup leaves session state the probe uses on the engine: an open transaction or savepoint,
   * a prepared statement or an open cursor (PostgreSQL); an open transaction or a database attached
   * beyond `main` and `temp` (SQLite). Setup and probe then replay as one document (ADR 0075
   * Decision 6.6, ADR 0077 Decision 5.3, ADR 0055 Decision 2.2). Checked on the engine where it can be.
   */
  readonly oneDocument?: true;
  /**
   * Example SQL, one per variant the engine grammar distinguishes (each optional keyword, each
   * alternative). Each probe is valid on the engine after `setup`. Only probes are parsed.
   */
  readonly probes: readonly string[];
  /** The engine documentation of the form. */
  readonly reference: string;
  /**
   * Rejection probes: single statements the engine refuses after `setup`, which the dialect's
   * parser must refuse too. A refusal that only replay gives is not one. They do not count in
   * coverage.
   */
  readonly rejects?: readonly string[];
  /** SQL run on the engine before each probe, never parsed: the objects the probe needs. */
  readonly setup?: string;
  /** Why the native check cannot run these probes (a missing file, extension or privilege). */
  readonly skipNative?: string;
}

export interface Section {
  readonly items: readonly Item[];
  readonly title: string;
}

export interface Catalog {
  readonly dialect: "postgresql" | "sqlite";
  /** The engine and version the catalog describes. */
  readonly engine: string;
  readonly sections: readonly Section[];
}

/**
 * `sections` as `count` contiguous parts of whole sections, in order, with about as many probes
 * each. Contiguous, because neighbouring sections share setups, and a setup used in two parts is
 * replayed twice. No part is empty when there are at least `count` sections.
 */
export const splitSections = (
  sections: readonly Section[],
  count: number,
): (readonly Section[])[] => {
  const weights = sections.map((section) =>
    section.items.reduce((sum, item) => sum + item.probes.length, 0),
  );
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let end = 0;
  let before = 0;
  return Array.from({ length: count }, (_, part) => {
    const start = end;
    // Each later part keeps at least one section.
    const last = sections.length - (count - part - 1);
    const target = (total * (part + 1)) / count;
    // Takes a first section, then each one that brings the running total closer to the target.
    while (
      end < sections.length &&
      (part === count - 1 ||
        end === start ||
        (end < last && Math.abs(before + weights[end]! - target) < Math.abs(before - target)))
    ) {
      before += weights[end]!;
      end += 1;
    }
    return sections.slice(start, end);
  });
};

/** Catalog mistakes: duplicate forms or probes, empty items. Empty when the catalog is sound. */
export const catalogProblems = (catalog: Catalog): string[] => {
  const problems: string[] = [];
  const probes = new Map<string, string>();
  const sections = new Set<string>();
  for (const section of catalog.sections) {
    if (sections.has(section.title)) {
      problems.push(`duplicate section "${section.title}"`);
    }
    sections.add(section.title);
    const forms = new Set<string>();
    for (const item of section.items) {
      const where = `${section.title} / ${item.form}`;
      if (forms.has(item.form)) {
        problems.push(`duplicate form ${where}`);
      }
      forms.add(item.form);
      if (item.probes.length === 0) {
        problems.push(`no probe in ${where}`);
      }
      if (item.oneDocument && item.setup === undefined) {
        problems.push(`oneDocument without setup in ${where}`);
      }
      const texts = [
        ...item.probes.map((sql) => ({ kind: "probe", sql })),
        ...(item.rejects ?? []).map((sql) => ({ kind: "rejection probe", sql })),
      ];
      for (const { kind, sql } of texts) {
        const key = sql.trim();
        const other = probes.get(key);
        if (other !== undefined) {
          problems.push(`${kind} of ${where} repeats one of ${other}: ${key}`);
        }
        probes.set(key, where);
      }
    }
  }
  return problems;
};
