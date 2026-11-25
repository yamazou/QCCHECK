/**
 * Resolve formal customer name from ERP master ms_cust.
 *
 * part_customer.customer_abbrev usually matches ms_cust.cust_short_name
 * (e.g. JVC, YEMI). Prefix match covers TOA → TOA BOGOR / TOA BEKASI.
 *
 * Lookup order:
 *  1) MS_CUST_DB env → [db].dbo.ms_cust
 *  2) QCCHECK.dbo.ms_cust (table or synonym — preferred for production)
 *  3) [hana.yanjin_dev].dbo.ms_cust
 *  4) auto-discover any online DB that has dbo.ms_cust
 */

const sql = require("mssql");

/** Prefer production DB name; discovery also tries hana.yanjin_dev and others. */
const DEFAULT_DB = "hana.yanjin";
const FALLBACK_DBS = ["hana.yanjin", "hana.yanjin_dev"];
let cachedTableSql = null;
let discoveryPromise = null;
let warnedFail = false;

function sanitizeDbName(name) {
  return String(name || "").replace(/]/g, "").trim();
}

function tableSqlForDb(dbName) {
  const db = sanitizeDbName(dbName);
  if (!db) return "dbo.ms_cust";
  return `[${db}].dbo.ms_cust`;
}

function candidateTableSqls() {
  const out = [];
  const seen = new Set();
  const add = (expr) => {
    const key = String(expr || "").toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(expr);
  };

  // Local synonym/table first — production-friendly when cross-DB is restricted.
  add("dbo.ms_cust");
  const envDb = sanitizeDbName(process.env.MS_CUST_DB);
  if (envDb) add(tableSqlForDb(envDb));
  for (const db of FALLBACK_DBS) add(tableSqlForDb(db));
  return out;
}

async function discoverMsCustTableSql(pool) {
  const candidates = candidateTableSqls();
  for (const tableSql of candidates) {
    try {
      await pool.request().query(`SELECT TOP 1 cust_name FROM ${tableSql}`);
      return tableSql;
    } catch (_e) {
      /* try next */
    }
  }

  try {
    const dbs = await pool.request().query(`
      SELECT name
      FROM sys.databases
      WHERE state_desc = N'ONLINE'
        AND name NOT IN (N'tempdb', N'model', N'msdb', N'master')
      ORDER BY CASE WHEN name = DB_NAME() THEN 0 ELSE 1 END, name
    `);
    for (const row of dbs.recordset) {
      const tableSql = tableSqlForDb(row.name);
      try {
        await pool.request().query(`SELECT TOP 1 cust_name FROM ${tableSql}`);
        return tableSql;
      } catch (_e) {
        /* try next */
      }
    }
  } catch (_e) {
    /* ignore discovery errors */
  }
  return null;
}

async function getMsCustTableSql(pool) {
  if (cachedTableSql) return cachedTableSql;
  if (!discoveryPromise) {
    discoveryPromise = discoverMsCustTableSql(pool)
      .then((found) => {
        cachedTableSql = found;
        if (!found && !warnedFail) {
          warnedFail = true;
          console.warn(
            "[customerLookup] ms_cust not found. Set MS_CUST_DB or create synonym dbo.ms_cust (see sql/340_ms_cust_synonym.sql)."
          );
        } else if (found) {
          console.log(`[customerLookup] using ${found}`);
        }
        return found;
      })
      .finally(() => {
        discoveryPromise = null;
      });
  }
  return discoveryPromise;
}

function matchSql(abbrevParam) {
  return `
    WHERE
      UPPER(LTRIM(RTRIM(m.cust_short_name))) = UPPER(${abbrevParam})
      OR UPPER(LTRIM(RTRIM(m.cust_code))) = UPPER(${abbrevParam})
      OR UPPER(LTRIM(RTRIM(m.cust_short_name))) LIKE UPPER(${abbrevParam}) + N' %'
      OR UPPER(REPLACE(LTRIM(RTRIM(m.cust_short_name)), N' ', N'')) = UPPER(REPLACE(${abbrevParam}, N' ', N''))
    ORDER BY
      CASE
        WHEN UPPER(LTRIM(RTRIM(m.cust_short_name))) = UPPER(${abbrevParam}) THEN 0
        WHEN UPPER(REPLACE(LTRIM(RTRIM(m.cust_short_name)), N' ', N'')) = UPPER(REPLACE(${abbrevParam}, N' ', N'')) THEN 1
        WHEN UPPER(LTRIM(RTRIM(m.cust_code))) = UPPER(${abbrevParam}) THEN 2
        ELSE 3
      END,
      m.cust_code
  `;
}

/**
 * @param {import("mssql").ConnectionPool} pool
 * @param {string|null|undefined} abbrev
 * @returns {Promise<string|null>}
 */
async function resolveCustomerNameFromAbbrev(pool, abbrev) {
  const key = abbrev != null ? String(abbrev).trim() : "";
  if (!key) return null;
  const tableSql = await getMsCustTableSql(pool);
  if (!tableSql) return null;
  try {
    const rs = await pool
      .request()
      .input("abbrev", sql.NVarChar(100), key)
      .query(`
        SELECT TOP 1 LTRIM(RTRIM(m.cust_name)) AS customerName
        FROM ${tableSql} m
        ${matchSql("@abbrev")}
      `);
    if (!rs.recordset.length) return null;
    const n = rs.recordset[0].customerName;
    return n != null && String(n).trim() !== "" ? String(n).trim() : null;
  } catch (e) {
    cachedTableSql = null;
    if (!warnedFail) {
      warnedFail = true;
      console.warn("[customerLookup] resolve failed:", e && e.message ? e.message : e);
    }
    return null;
  }
}

/**
 * SQL OUTER APPLY fragment to resolve cust_name from part_customer abbrev alias.
 * Uses cached/discovered table when available; otherwise env/default candidates via COALESCE subquery is too heavy —
 * prefer resolveCustomerNameFromAbbrev in Node for single-part lookups.
 */
function sqlOuterApplyCustomerName(abbrevExpr, applyAlias = "mc") {
  const tableSql = cachedTableSql || "dbo.ms_cust";
  return `
    OUTER APPLY (
      SELECT TOP 1 LTRIM(RTRIM(m.cust_name)) AS customerName
      FROM ${tableSql} m
      WHERE
        NULLIF(LTRIM(RTRIM(${abbrevExpr})), N'') IS NOT NULL
        AND (
          UPPER(LTRIM(RTRIM(m.cust_short_name))) = UPPER(LTRIM(RTRIM(${abbrevExpr})))
          OR UPPER(LTRIM(RTRIM(m.cust_code))) = UPPER(LTRIM(RTRIM(${abbrevExpr})))
          OR UPPER(LTRIM(RTRIM(m.cust_short_name))) LIKE UPPER(LTRIM(RTRIM(${abbrevExpr}))) + N' %'
          OR UPPER(REPLACE(LTRIM(RTRIM(m.cust_short_name)), N' ', N'')) = UPPER(REPLACE(LTRIM(RTRIM(${abbrevExpr})), N' ', N''))
        )
      ORDER BY
        CASE
          WHEN UPPER(LTRIM(RTRIM(m.cust_short_name))) = UPPER(LTRIM(RTRIM(${abbrevExpr}))) THEN 0
          WHEN UPPER(LTRIM(RTRIM(m.cust_code))) = UPPER(LTRIM(RTRIM(${abbrevExpr}))) THEN 1
          ELSE 2
        END,
        m.cust_code
    ) ${applyAlias}
  `;
}

module.exports = {
  resolveCustomerNameFromAbbrev,
  sqlOuterApplyCustomerName,
  getMsCustTableSql,
  MS_CUST_DB: sanitizeDbName(process.env.MS_CUST_DB || DEFAULT_DB)
};
