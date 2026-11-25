/**
 * Master data admin API (parts, processes, drawings, point checks).
 */

const {
  resolveCustomerNameFromAbbrev,
  sqlOuterApplyCustomerName
} = require("./customerLookup");

function registerAdminRoutes(app, sql, getPool) {
  function normalizePartNo(input) {
    let s = String(input || "").trim();
    try {
      s = s.normalize("NFKC");
    } catch (_e) {
      /* ignore */
    }
    s = s.replace(/[\u200B-\u200D\uFEFF]/g, "");
    return s.replace(/\s+/g, "").replace(/-/g, "").toUpperCase();
  }

  /**
   * SQL expression matching normalizePartNo for ASCII-ish part numbers:
   * trim, remove tab/space/hyphen, uppercase. Use with @partNo already normalized in Node.
   */
  function sqlNormalizedPartNoExpr(tableAlias, colName = "part_no") {
    return (
      `UPPER(REPLACE(REPLACE(REPLACE(LTRIM(RTRIM(ISNULL(${tableAlias}.${colName}, N''))), ` +
      `CHAR(9), N''), N' ', N''), N'-', N''))`
    );
  }

  /** Map mssql rows so res.json never hits bigint serialization errors. */
  function rowsForJson(recordset) {
    const rows = Array.isArray(recordset) ? recordset : [];
    return rows.map((r) => {
      const o = {};
      for (const [k, v] of Object.entries(r)) {
        o[k] = typeof v === "bigint" ? String(v) : v;
      }
      return o;
    });
  }

  function mssqlUniqueErrorNumber(err) {
    return Number(err?.number ?? err?.originalError?.number);
  }

  /** SQL Server: 2627 = UNIQUE KEY, 2601 = unique index duplicate */
  function isSqlUniqueConstraintError(err) {
    const n = mssqlUniqueErrorNumber(err);
    return n === 2627 || n === 2601;
  }

  function isMachineMasterUniqueViolation(err) {
    const msg = String(err?.message ?? "");
    if (isSqlUniqueConstraintError(err)) {
      return /machine_master/i.test(msg) || /UQ_machine_master_no/i.test(msg);
    }
    return /UQ_machine_master_no/i.test(msg) || (/duplicate key/i.test(msg) && /machine_master/i.test(msg));
  }

  function isPicMasterUniqueViolation(err) {
    const msg = String(err?.message ?? "");
    if (isSqlUniqueConstraintError(err)) {
      return /pic_master/i.test(msg) || /UQ_pic_master_no/i.test(msg);
    }
    return /UQ_pic_master_no/i.test(msg) || (/duplicate key/i.test(msg) && /pic_master/i.test(msg));
  }

  function isPicMasterLoginIdUniqueViolation(err) {
    const msg = String(err?.message ?? "");
    if (isSqlUniqueConstraintError(err)) {
      return /UQ_pic_master_login_id/i.test(msg);
    }
    return /UQ_pic_master_login_id/i.test(msg) || (/duplicate key/i.test(msg) && /login_id/i.test(msg));
  }

  /** part_master UNIQUE (format_id, part_no) */
  function isPartMasterFormatPartUniqueViolation(err) {
    const msg = String(err?.message ?? "");
    if (/UQ_pm_format_part_order/i.test(msg)) return false;
    const partConstraintHit = /UQ_pm_format_part/i.test(msg) && !/UQ_pm_format_part_order/i.test(msg);
    if (isSqlUniqueConstraintError(err)) {
      return /part_master/i.test(msg) || partConstraintHit;
    }
    return partConstraintHit || (/duplicate key/i.test(msg) && /part_master/i.test(msg));
  }

  /** process_master UNIQUE (format_id, part_no, display_order) */
  function isProcessMasterOrderUniqueViolation(err) {
    const msg = String(err?.message ?? "");
    if (isSqlUniqueConstraintError(err)) {
      return /process_master/i.test(msg) || /UQ_pm_format_part_order/i.test(msg);
    }
    return /UQ_pm_format_part_order/i.test(msg) || (/duplicate key/i.test(msg) && /process_master/i.test(msg));
  }

  async function nextProcessDisplayOrder(pool, formatId, partNo) {
    const rs = await pool.request()
      .input("formatId", sql.Int, formatId)
      .input("partNo", sql.NVarChar(100), normalizePartNo(partNo))
      .query(`
        SELECT ISNULL(MAX(display_order), 0) + 1 AS n
        FROM dbo.process_master
        WHERE format_id = @formatId AND UPPER(LTRIM(RTRIM(part_no))) = @partNo
      `);
    return rs.recordset[0].n;
  }

  async function hasPointCheckInputModeColumn(pool) {
    const rs = await pool.request().query(`
      SELECT CASE WHEN COL_LENGTH('dbo.point_check_reference', 'input_mode') IS NULL THEN 0 ELSE 1 END AS hasCol
    `);
    return !!(rs.recordset[0] && rs.recordset[0].hasCol);
  }

  async function hasPointCheckCriteriaRangeColumns(pool) {
    const rs = await pool.request().query(`
      SELECT
        CASE WHEN COL_LENGTH('dbo.point_check_reference', 'criteria_min') IS NULL THEN 0 ELSE 1 END AS hasMin,
        CASE WHEN COL_LENGTH('dbo.point_check_reference', 'criteria_max') IS NULL THEN 0 ELSE 1 END AS hasMax
    `);
    return !!(rs.recordset[0] && rs.recordset[0].hasMin && rs.recordset[0].hasMax);
  }

  function parseNullableDecimal(value, fieldName) {
    if (value == null) return null;
    let s = String(value).trim();
    if (!s) return null;
    // Accept variants like "- 83.2", "+83.8", full-width plus/minus.
    s = s
      .replace(/\u3000/g, " ")
      .replace(/[＋﹢]/g, "+")
      .replace(/[－−—–﹣]/g, "-")
      .replace(/\s+/g, "");
    if (/^[+-]?\d+,\d+$/.test(s)) {
      s = s.replace(",", ".");
    }
    const n = Number(s);
    if (!Number.isFinite(n)) throw new Error(`${fieldName} must be numeric`);
    return n;
  }

  /** Catalog: all active parts + processes per part */
  app.get("/api/admin/catalog", async (req, res) => {
    const formatId = Number(req.query.formatId);
    if (!formatId) return res.status(400).json({ message: "formatId is required" });
    try {
      const pool = await getPool();
      const catalogSqlWithMsCust = `
          IF OBJECT_ID('dbo.part_master', 'U') IS NULL
          BEGIN
            THROW 50001, 'part_master table not found. Run sql/17_part_master.sql first.', 1;
          END
          SELECT
            pm.part_no AS partNo,
            pm.part_name AS partName,
            CASE
              WHEN pcust.active_flag = 1 THEN
                COALESCE(
                  NULLIF(LTRIM(RTRIM(mc.customerName)), N''),
                  NULLIF(LTRIM(RTRIM(pcust.customer_abbrev)), N'')
                )
              ELSE NULL
            END AS customer,
            pm.created_at AS createdAt
          FROM dbo.part_master pm
          LEFT JOIN dbo.part_customer pcust
            ON pcust.format_id = pm.format_id
           AND UPPER(LTRIM(RTRIM(pcust.part_no))) = UPPER(LTRIM(RTRIM(pm.part_no)))
          ${sqlOuterApplyCustomerName("pcust.customer_abbrev", "mc")}
          WHERE pm.format_id = @formatId AND pm.active_flag = 1
          ORDER BY pm.part_no
        `;
      const catalogSqlAbbrevOnly = `
          IF OBJECT_ID('dbo.part_master', 'U') IS NULL
          BEGIN
            THROW 50001, 'part_master table not found. Run sql/17_part_master.sql first.', 1;
          END
          SELECT
            pm.part_no AS partNo,
            pm.part_name AS partName,
            CASE
              WHEN pcust.active_flag = 1 THEN pcust.customer_abbrev
              ELSE NULL
            END AS customer,
            pm.created_at AS createdAt
          FROM dbo.part_master pm
          LEFT JOIN dbo.part_customer pcust
            ON pcust.format_id = pm.format_id
           AND UPPER(LTRIM(RTRIM(pcust.part_no))) = UPPER(LTRIM(RTRIM(pm.part_no)))
          WHERE pm.format_id = @formatId AND pm.active_flag = 1
          ORDER BY pm.part_no
        `;
      let nameRs;
      try {
        nameRs = await pool.request()
          .input("formatId", sql.Int, formatId)
          .query(catalogSqlWithMsCust);
      } catch (_e) {
        nameRs = await pool.request()
          .input("formatId", sql.Int, formatId)
          .query(catalogSqlAbbrevOnly);
      }
      const nameByPart = {};
      for (const r of nameRs.recordset) {
        nameByPart[r.partNo] = r.partName || r.partNo;
      }

      const procRs = await pool.request()
        .input("formatId", sql.Int, formatId)
        .query(`
          SELECT process_master_id AS processMasterId, part_no AS partNo, process_name AS processName,
                 display_order AS displayOrder, active_flag AS activeFlag
          FROM dbo.process_master
          WHERE format_id = @formatId AND part_no IS NOT NULL
          ORDER BY part_no, display_order
        `);

      const partMap = new Map();
      for (const r of nameRs.recordset) {
        const pn = r.partNo;
        if (!pn || partMap.has(pn)) continue;
        partMap.set(pn, {
          partNo: pn,
          partName: r.partName || pn,
          customer: r.customer == null ? "" : String(r.customer).trim(),
          createdAt: r.createdAt || null,
          processes: []
        });
      }
      for (const row of procRs.recordset) {
        const pn = row.partNo;
        if (!partMap.has(pn)) {
          partMap.set(pn, {
            partNo: pn,
            partName: nameByPart[pn] || pn,
            customer: "",
            createdAt: null,
            processes: []
          });
        }
        partMap.get(pn).processes.push({
          processMasterId: row.processMasterId,
          processName: row.processName,
          displayOrder: row.displayOrder,
          activeFlag: !!row.activeFlag
        });
      }

      res.json({ parts: [...partMap.values()] });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });

  /** Header branding (company / department / logo) per format */
  app.get("/api/admin/header-branding", async (req, res) => {
    const formatId = Number(req.query.formatId);
    if (!formatId) return res.status(400).json({ message: "formatId is required" });
    try {
      const pool = await getPool();
      const rs = await pool.request()
        .input("formatId", sql.Int, formatId)
        .query(`
          IF OBJECT_ID('dbo.format_header_branding', 'U') IS NULL
          BEGIN
            SELECT
              CAST(NULL AS NVARCHAR(200)) AS companyName,
              CAST(NULL AS NVARCHAR(200)) AS departmentName,
              CAST(NULL AS NVARCHAR(500)) AS logoUrl;
          END
          ELSE
          BEGIN
            SELECT TOP 1
              company_name AS companyName,
              department_name AS departmentName,
              logo_url AS logoUrl
            FROM dbo.format_header_branding
            WHERE format_id = @formatId AND active_flag = 1
            ORDER BY updated_at DESC, format_header_branding_id DESC;
          END
        `);
      const row = rs.recordset[0] || {};
      res.json({
        companyName: row.companyName || null,
        departmentName: row.departmentName || null,
        logoUrl: row.logoUrl || null
      });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });

  app.patch("/api/admin/header-branding", async (req, res) => {
    const formatId = Number(req.query.formatId);
    const companyName = String((req.body || {}).companyName || "").trim();
    const departmentName = String((req.body || {}).departmentName || "").trim();
    const logoUrlRaw = (req.body || {}).logoUrl;
    const logoUrl = logoUrlRaw == null ? "" : String(logoUrlRaw).trim();
    if (!formatId) {
      return res.status(400).json({ message: "formatId is required" });
    }
    if (!companyName || !departmentName) {
      return res.status(400).json({ message: "companyName and departmentName are required" });
    }
    try {
      const pool = await getPool();
      await pool.request()
        .input("formatId", sql.Int, formatId)
        .input("companyName", sql.NVarChar(200), companyName.slice(0, 200))
        .input("departmentName", sql.NVarChar(200), departmentName.slice(0, 200))
        .input("logoUrl", sql.NVarChar(500), logoUrl ? logoUrl.slice(0, 500) : null)
        .query(`
          IF OBJECT_ID('dbo.format_header_branding', 'U') IS NULL
          BEGIN
            THROW 50001, 'format_header_branding table not found. Run sql/16_format_header_branding.sql first.', 1;
          END

          MERGE dbo.format_header_branding AS t
          USING (
            SELECT
              @formatId AS format_id,
              @companyName AS company_name,
              @departmentName AS department_name,
              @logoUrl AS logo_url
          ) AS s
          ON t.format_id = s.format_id
          WHEN MATCHED THEN
            UPDATE SET
              company_name = s.company_name,
              department_name = s.department_name,
              logo_url = s.logo_url,
              active_flag = 1,
              updated_at = SYSDATETIME()
          WHEN NOT MATCHED THEN
            INSERT (format_id, company_name, department_name, logo_url, active_flag)
            VALUES (s.format_id, s.company_name, s.department_name, s.logo_url, 1);
        `);
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });

  /** Drawings + point checks for one part (admin; includes inactive) */
  app.get("/api/admin/part-detail", async (req, res) => {
    const formatId = Number(req.query.formatId);
    const partNo = normalizePartNo(req.query.partNo);
    if (!formatId || !partNo) {
      return res.status(400).json({ message: "formatId and partNo are required" });
    }
    try {
      const pool = await getPool();
      const hasInputMode = await hasPointCheckInputModeColumn(pool);
      const hasCriteriaRange = await hasPointCheckCriteriaRangeColumns(pool);
      const dr = await pool.request()
        .input("formatId", sql.Int, formatId)
        .input("partNo", sql.NVarChar(100), partNo)
        .query(`
          SELECT dr.drawing_ref_id AS drawingRefId, dr.process_code AS processCode, dr.drawing_no AS drawingNo,
                 dr.drawing_name AS drawingName, dr.file_url AS fileUrl, dr.note, dr.active_flag AS activeFlag
          FROM dbo.drawing_reference dr
          LEFT JOIN dbo.process_master fpm
            ON fpm.format_id = dr.format_id
            AND ${sqlNormalizedPartNoExpr("fpm")} = @partNo
            AND dr.process_code IS NOT NULL
            AND fpm.process_name = dr.process_code
          WHERE dr.format_id = @formatId AND ${sqlNormalizedPartNoExpr("dr")} = @partNo
          ORDER BY
            CASE WHEN dr.process_code IS NULL THEN 0 ELSE 1 END,
            CASE WHEN dr.process_code IS NULL THEN 0 ELSE COALESCE(fpm.display_order, 2147483646) END,
            dr.process_code,
            dr.drawing_no
        `);
      const pc = await pool.request()
        .input("formatId", sql.Int, formatId)
        .input("partNo", sql.NVarChar(100), partNo)
        .query(hasInputMode
          ? `
            SELECT pcr.point_check_ref_id AS pointCheckRefId, pcr.process_code AS processCode, pcr.check_code AS checkCode,
                   pcr.check_point AS pointCheckText, pcr.criteria, pcr.check_method AS checkMethod, pcr.note,
                   pcr.active_flag AS activeFlag, ISNULL(NULLIF(pcr.input_mode, ''), 'OKNG') AS inputMode
                   ${hasCriteriaRange
                      ? ", pcr.criteria_min AS criteriaMin, pcr.criteria_max AS criteriaMax"
                      : ", CAST(NULL AS DECIMAL(18,4)) AS criteriaMin, CAST(NULL AS DECIMAL(18,4)) AS criteriaMax"}
            FROM dbo.point_check_reference pcr
            LEFT JOIN dbo.process_master fpm
              ON fpm.format_id = pcr.format_id
              AND ${sqlNormalizedPartNoExpr("fpm")} = @partNo
              AND pcr.process_code IS NOT NULL
              AND fpm.process_name = pcr.process_code
            WHERE pcr.format_id = @formatId AND ${sqlNormalizedPartNoExpr("pcr")} = @partNo
            ORDER BY
              CASE WHEN NULLIF(LTRIM(RTRIM(ISNULL(pcr.process_code, N''))), N'') IS NULL THEN 1 ELSE 0 END,
              CASE WHEN NULLIF(LTRIM(RTRIM(ISNULL(pcr.process_code, N''))), N'') IS NULL
                THEN 2147483647
                ELSE COALESCE(fpm.display_order, 2147483646)
              END,
              pcr.process_code,
              UPPER(LTRIM(RTRIM(ISNULL(pcr.check_code, N''))))
          `
          : `
            SELECT pcr.point_check_ref_id AS pointCheckRefId, pcr.process_code AS processCode, pcr.check_code AS checkCode,
                   pcr.check_point AS pointCheckText, pcr.criteria, pcr.check_method AS checkMethod, pcr.note,
                   pcr.active_flag AS activeFlag, CAST('OKNG' AS VARCHAR(20)) AS inputMode
                   ${hasCriteriaRange
                      ? ", pcr.criteria_min AS criteriaMin, pcr.criteria_max AS criteriaMax"
                      : ", CAST(NULL AS DECIMAL(18,4)) AS criteriaMin, CAST(NULL AS DECIMAL(18,4)) AS criteriaMax"}
            FROM dbo.point_check_reference pcr
            LEFT JOIN dbo.process_master fpm
              ON fpm.format_id = pcr.format_id
              AND ${sqlNormalizedPartNoExpr("fpm")} = @partNo
              AND pcr.process_code IS NOT NULL
              AND fpm.process_name = pcr.process_code
            WHERE pcr.format_id = @formatId AND ${sqlNormalizedPartNoExpr("pcr")} = @partNo
            ORDER BY
              CASE WHEN NULLIF(LTRIM(RTRIM(ISNULL(pcr.process_code, N''))), N'') IS NULL THEN 1 ELSE 0 END,
              CASE WHEN NULLIF(LTRIM(RTRIM(ISNULL(pcr.process_code, N''))), N'') IS NULL
                THEN 2147483647
                ELSE COALESCE(fpm.display_order, 2147483646)
              END,
              pcr.process_code,
              UPPER(LTRIM(RTRIM(ISNULL(pcr.check_code, N''))))
          `);
      let customerAbbrev = null;
      let customerName = null;
      try {
        const cust = await pool.request()
          .input("formatId", sql.Int, formatId)
          .input("partNo", sql.NVarChar(100), partNo)
          .query(`
            SELECT customer_abbrev AS customerAbbrev
            FROM dbo.part_customer pcust
            WHERE pcust.format_id = @formatId AND ${sqlNormalizedPartNoExpr("pcust")} = @partNo AND pcust.active_flag = 1
          `);
        if (cust.recordset.length && cust.recordset[0].customerAbbrev != null) {
          customerAbbrev = String(cust.recordset[0].customerAbbrev).trim() || null;
        }
        customerName = await resolveCustomerNameFromAbbrev(pool, customerAbbrev);
      } catch (_e) {
        /* ignore */
      }

      let sopFileUrl = null;
      try {
        const sop = await pool.request()
          .input("formatId", sql.Int, formatId)
          .input("partNo", sql.NVarChar(100), partNo)
          .query(`
            IF COL_LENGTH('dbo.part_master', 'sop_file_url') IS NULL
              SELECT CAST(NULL AS NVARCHAR(500)) AS sopFileUrl WHERE 1 = 0;
            ELSE
              SELECT TOP 1 LTRIM(RTRIM(pm.sop_file_url)) AS sopFileUrl
              FROM dbo.part_master pm
              WHERE pm.format_id = @formatId
                AND ${sqlNormalizedPartNoExpr("pm")} = @partNo
                AND pm.active_flag = 1;
          `);
        if (sop.recordset.length && sop.recordset[0].sopFileUrl != null) {
          const s = String(sop.recordset[0].sopFileUrl).trim();
          sopFileUrl = s || null;
        }
      } catch (_e) {
        sopFileUrl = null;
      }

      res.json({
        drawings: rowsForJson(dr.recordset),
        pointChecks: rowsForJson(pc.recordset),
        customerAbbrev: customerAbbrev || null,
        customerName: customerName || null,
        sopFileUrl
      });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });

  /** Save / clear SOP file URL for a part. */
  app.patch("/api/admin/parts/:partNo/sop", async (req, res) => {
    const partNo = normalizePartNo(req.params.partNo);
    const formatId = Number(req.query.formatId);
    const raw = (req.body || {}).sopFileUrl;
    const sopFileUrl =
      raw === undefined || raw === null ? null : String(raw).trim() || null;
    if (!formatId || !partNo) {
      return res.status(400).json({ message: "formatId query and partNo are required" });
    }
    try {
      const pool = await getPool();
      const rs = await pool.request()
        .input("formatId", sql.Int, formatId)
        .input("partNo", sql.NVarChar(100), partNo)
        .input("sopFileUrl", sql.NVarChar(500), sopFileUrl)
        .query(`
          IF OBJECT_ID('dbo.part_master', 'U') IS NULL
          BEGIN
            THROW 50001, 'part_master table not found. Run sql/17_part_master.sql first.', 1;
          END
          IF COL_LENGTH('dbo.part_master', 'sop_file_url') IS NULL
          BEGIN
            THROW 50002, 'sop_file_url column not found. Run sql/338_part_master_sop_file.sql first.', 1;
          END

          UPDATE dbo.part_master
          SET sop_file_url = @sopFileUrl, updated_at = SYSDATETIME()
          WHERE format_id = @formatId
            AND ${sqlNormalizedPartNoExpr("part_master")} = @partNo
          ;
          SELECT @@ROWCOUNT AS n;
        `);
      if (!rs.recordset[0] || Number(rs.recordset[0].n) === 0) {
        return res.status(404).json({ message: "part not found" });
      }
      res.json({ ok: true, sopFileUrl });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });

  /** New part: part master row, and optional first process. */
  app.post("/api/admin/parts", async (req, res) => {
    const { formatId, partNo, partName, firstProcessName } = req.body || {};
    const pn = normalizePartNo(partNo);
    const pname = String(partName || "").trim();
    const proc0 = firstProcessName != null ? String(firstProcessName).trim() : "";
    if (!formatId || !pn || !pname) {
      return res.status(400).json({ message: "formatId, partNo, partName are required" });
    }
    let transaction;
    try {
      const pool = await getPool();
      transaction = new sql.Transaction(pool);
      await transaction.begin();

      const dup = await new sql.Request(transaction)
        .input("formatId", sql.Int, Number(formatId))
        .input("partNo", sql.NVarChar(50), pn)
        .query(`
          IF OBJECT_ID('dbo.part_master', 'U') IS NULL
          BEGIN
            THROW 50001, 'part_master table not found. Run sql/17_part_master.sql first.', 1;
          END
          SELECT 1 AS x FROM dbo.process_master WHERE format_id=@formatId AND part_no=@partNo
          UNION ALL
          SELECT 1 AS x FROM dbo.part_master WHERE format_id=@formatId AND part_no=@partNo
        `);
      if (dup.recordset.length) {
        await transaction.rollback();
        return res.status(409).json({
          message: `この Part No はこのフォーマットで既に使用されています（部品マスタまたは工程マスタ）: "${pn}"`
        });
      }

      await new sql.Request(transaction)
        .input("formatId", sql.Int, Number(formatId))
        .input("partNo", sql.NVarChar(50), pn)
        .input("partName", sql.NVarChar(200), pname)
        .query(`
          IF OBJECT_ID('dbo.part_master', 'U') IS NULL
          BEGIN
            THROW 50001, 'part_master table not found. Run sql/17_part_master.sql first.', 1;
          END
          INSERT INTO dbo.part_master (format_id, part_no, part_name, active_flag)
          VALUES (@formatId, @partNo, @partName, 1)
        `);

      if (proc0) {
        const ord = await nextProcessDisplayOrder(pool, Number(formatId), pn);
        await new sql.Request(transaction)
          .input("formatId", sql.Int, Number(formatId))
          .input("partNo", sql.NVarChar(50), pn)
          .input("processName", sql.NVarChar(200), proc0)
          .input("displayOrder", sql.Int, ord)
          .query(`
            INSERT INTO dbo.process_master (format_id, part_no, process_name, display_order)
            VALUES (@formatId, @partNo, @processName, @displayOrder)
          `);
      }

      await transaction.commit();
      res.status(201).json({ ok: true, partNo: pn });
    } catch (e) {
      if (transaction) try { await transaction.rollback(); } catch (_e) { /* ignore */ }
      if (isPartMasterFormatPartUniqueViolation(e)) {
        return res.status(409).json({
          message: `この Part No は既にこのフォーマットに登録されています: "${pn}"`
        });
      }
      if (isProcessMasterOrderUniqueViolation(e)) {
        return res.status(409).json({
          message: `この Part No と工程表示順の組み合わせは既に存在します: "${pn}"`
        });
      }
      res.status(500).json({ message: e.message });
    }
  });

  /**
   * Remove a part and all related rows: saved checksheets (header/process/row/checks),
   * process_master, drawing_reference, point_check_reference, part_customer (if table exists).
   */
  app.delete("/api/admin/parts/:partNo", async (req, res) => {
    const pn = normalizePartNo(req.params.partNo);
    const formatId = Number(req.query.formatId);
    if (!formatId || !pn) {
      return res.status(400).json({ message: "formatId query and partNo path are required" });
    }
    let transaction;
    try {
      const pool = await getPool();
      const exists = await pool.request()
        .input("formatId", sql.Int, formatId)
        .input("partNo", sql.NVarChar(100), pn)
        .query(`
          SELECT 1 AS x FROM dbo.process_master
          WHERE format_id = @formatId AND UPPER(LTRIM(RTRIM(part_no))) = @partNo
          UNION ALL
          SELECT 1 AS x FROM dbo.part_master
          WHERE format_id = @formatId AND UPPER(LTRIM(RTRIM(part_no))) = @partNo
        `);
      if (!exists.recordset.length) {
        return res.status(404).json({ message: "part not found for this format" });
      }

      transaction = new sql.Transaction(pool);
      await transaction.begin();

      const del = (queryText) =>
        new sql.Request(transaction)
          .input("formatId", sql.Int, formatId)
          .input("partNo", sql.NVarChar(100), pn)
          .query(queryText);

      await del(`
        DELETE crc
        FROM dbo.checksheet_row_check crc
        INNER JOIN dbo.checksheet_row cr ON cr.row_id = crc.row_id
        INNER JOIN dbo.checksheet_process cp ON cp.process_id = cr.process_id
        INNER JOIN dbo.checksheet_header ch ON ch.header_id = cp.header_id
        WHERE ch.format_id = @formatId AND UPPER(LTRIM(RTRIM(ch.part_no))) = @partNo
      `);
      await del(`
        DELETE cr
        FROM dbo.checksheet_row cr
        INNER JOIN dbo.checksheet_process cp ON cp.process_id = cr.process_id
        INNER JOIN dbo.checksheet_header ch ON ch.header_id = cp.header_id
        WHERE ch.format_id = @formatId AND UPPER(LTRIM(RTRIM(ch.part_no))) = @partNo
      `);
      await del(`
        DELETE cp
        FROM dbo.checksheet_process cp
        INNER JOIN dbo.checksheet_header ch ON ch.header_id = cp.header_id
        WHERE ch.format_id = @formatId AND UPPER(LTRIM(RTRIM(ch.part_no))) = @partNo
      `);
      await del(`
        DELETE FROM dbo.checksheet_header
        WHERE format_id = @formatId AND UPPER(LTRIM(RTRIM(part_no))) = @partNo
      `);
      await del(`
        DELETE FROM dbo.process_master
        WHERE format_id = @formatId AND UPPER(LTRIM(RTRIM(part_no))) = @partNo
      `);
      await del(`
        DELETE FROM dbo.drawing_reference
        WHERE format_id = @formatId AND UPPER(LTRIM(RTRIM(part_no))) = @partNo
      `);
      await del(`
        DELETE FROM dbo.point_check_reference
        WHERE format_id = @formatId AND UPPER(LTRIM(RTRIM(part_no))) = @partNo
      `);
      await del(`
        IF OBJECT_ID(N'dbo.part_customer', N'U') IS NOT NULL
          DELETE FROM dbo.part_customer WHERE format_id = @formatId AND UPPER(LTRIM(RTRIM(part_no))) = @partNo;
      `);
      await del(`
        IF OBJECT_ID(N'dbo.part_master', N'U') IS NOT NULL
          DELETE FROM dbo.part_master WHERE format_id = @formatId AND UPPER(LTRIM(RTRIM(part_no))) = @partNo;
      `);

      await transaction.commit();
      res.json({ ok: true });
    } catch (e) {
      if (transaction) try { await transaction.rollback(); } catch (_e) { /* ignore */ }
      res.status(500).json({ message: e.message });
    }
  });

  /** Add process to existing part */
  app.post("/api/admin/processes", async (req, res) => {
    const { formatId, partNo, processName } = req.body || {};
    const pn = normalizePartNo(partNo);
    const pname = String(processName || "").trim();
    if (!formatId || !pn || !pname) {
      return res.status(400).json({ message: "formatId, partNo, processName are required" });
    }
    try {
      const pool = await getPool();
      const ord = await nextProcessDisplayOrder(pool, Number(formatId), pn);
      await pool.request()
        .input("formatId", sql.Int, Number(formatId))
        .input("partNo", sql.NVarChar(50), pn)
        .input("processName", sql.NVarChar(200), pname)
        .input("displayOrder", sql.Int, ord)
        .query(`
          INSERT INTO dbo.process_master (format_id, part_no, process_name, display_order)
          VALUES (@formatId, @partNo, @processName, @displayOrder)
        `);
      res.status(201).json({ ok: true, displayOrder: ord });
    } catch (e) {
      if (isProcessMasterOrderUniqueViolation(e)) {
        return res.status(409).json({
          message: `この Part No と工程表示順の組み合わせは既に存在します: "${pn}"`
        });
      }
      res.status(500).json({ message: e.message });
    }
  });

  app.patch("/api/admin/processes/:processMasterId", async (req, res) => {
    const id = Number(req.params.processMasterId);
    const { processName, displayOrder, activeFlag } = req.body || {};
    if (!id) return res.status(400).json({ message: "invalid processMasterId" });
    const hasDisplayOrder = displayOrder != null && String(displayOrder).trim() !== "";
    let displayOrderNum = null;
    if (hasDisplayOrder) {
      displayOrderNum = Number(displayOrder);
      if (!Number.isInteger(displayOrderNum) || displayOrderNum < 0) {
        return res.status(400).json({ message: "displayOrder must be an integer >= 0" });
      }
    }
    try {
      const pool = await getPool();
      if (processName == null && activeFlag == null && !hasDisplayOrder) {
        return res.status(400).json({ message: "nothing to update" });
      }

      const transaction = new sql.Transaction(pool);
      await transaction.begin();
      try {
        const curRs = await new sql.Request(transaction)
          .input("id", sql.Int, id)
          .query(`
            SELECT process_master_id AS processMasterId, format_id AS formatId, part_no AS partNo, display_order AS displayOrder
            FROM dbo.process_master
            WHERE process_master_id = @id
          `);
        if (!curRs.recordset.length) {
          await transaction.rollback();
          return res.status(404).json({ message: "not found" });
        }
        const current = curRs.recordset[0];

        if (hasDisplayOrder && displayOrderNum !== Number(current.displayOrder)) {
          // Process order is unique per part_no, so swap within the same part safely via temporary order.
          const tempOrder = -id;
          await new sql.Request(transaction)
            .input("id", sql.Int, id)
            .input("tempOrder", sql.Int, tempOrder)
            .query(`
              UPDATE dbo.process_master
              SET display_order = @tempOrder, updated_at = SYSDATETIME()
              WHERE process_master_id = @id
            `);

          const conflictRs = await new sql.Request(transaction)
            .input("id", sql.Int, id)
            .input("formatId", sql.Int, Number(current.formatId))
            .input("partNo", sql.NVarChar(100), normalizePartNo(current.partNo))
            .input("displayOrder", sql.Int, displayOrderNum)
            .query(`
              SELECT TOP 1 process_master_id AS processMasterId
              FROM dbo.process_master
              WHERE format_id = @formatId
                AND UPPER(LTRIM(RTRIM(part_no))) = @partNo
                AND display_order = @displayOrder
                AND process_master_id <> @id
            `);

          if (conflictRs.recordset.length) {
            await new sql.Request(transaction)
              .input("conflictId", sql.Int, Number(conflictRs.recordset[0].processMasterId))
              .input("currentOrder", sql.Int, Number(current.displayOrder))
              .query(`
                UPDATE dbo.process_master
                SET display_order = @currentOrder, updated_at = SYSDATETIME()
                WHERE process_master_id = @conflictId
              `);
          }

          await new sql.Request(transaction)
            .input("id", sql.Int, id)
            .input("displayOrder", sql.Int, displayOrderNum)
            .query(`
              UPDATE dbo.process_master
              SET display_order = @displayOrder, updated_at = SYSDATETIME()
              WHERE process_master_id = @id
            `);
        }

        const reqSql = new sql.Request(transaction).input("id", sql.Int, id);
        const sets = ["updated_at = SYSDATETIME()"];
        if (processName != null) {
          reqSql.input("processName", sql.NVarChar(200), String(processName).trim());
          sets.push("process_name = @processName");
        }
        if (activeFlag != null) {
          reqSql.input("activeFlag", sql.Bit, !!activeFlag);
          sets.push("active_flag = @activeFlag");
        }
        if (sets.length > 1) {
          await reqSql.query(`
            UPDATE dbo.process_master SET ${sets.join(", ")}
            WHERE process_master_id = @id
          `);
        }

        await transaction.commit();
      } catch (txErr) {
        try { await transaction.rollback(); } catch (_e) { /* ignore */ }
        throw txErr;
      }
      res.json({ ok: true });
    } catch (e) {
      if (isProcessMasterOrderUniqueViolation(e)) {
        return res.status(409).json({
          message: "この Part の工程表示順が別の工程と重複しています。"
        });
      }
      res.status(500).json({ message: e.message });
    }
  });

  app.delete("/api/admin/processes/:processMasterId", async (req, res) => {
    const id = Number(req.params.processMasterId);
    const formatId = Number(req.query.formatId);
    const partNo = normalizePartNo(req.query.partNo);
    if (!id || !formatId || !partNo) {
      return res.status(400).json({ message: "processMasterId, formatId and partNo query are required" });
    }
    let transaction;
    try {
      const pool = await getPool();
      const v = await pool.request()
        .input("id", sql.Int, id)
        .input("formatId", sql.Int, formatId)
        .input("partNo", sql.NVarChar(50), partNo)
        .query(`
          SELECT 1 AS x FROM dbo.process_master
          WHERE process_master_id = @id
            AND format_id = @formatId
            AND UPPER(LTRIM(RTRIM(part_no))) = @partNo
        `);
      if (!v.recordset.length) return res.status(404).json({ message: "not found" });

      transaction = new sql.Transaction(pool);
      await transaction.begin();

      // Keep historical checksheet data by detaching process_master_id.
      await new sql.Request(transaction)
        .input("id", sql.Int, id)
        .query(`
          UPDATE dbo.checksheet_process
          SET process_master_id = NULL,
              updated_at = SYSDATETIME()
          WHERE process_master_id = @id
        `);

      await new sql.Request(transaction)
        .input("id", sql.Int, id)
        .query(`DELETE FROM dbo.process_master WHERE process_master_id = @id`);

      await transaction.commit();
      res.json({ ok: true });
    } catch (e) {
      if (transaction) {
        try { await transaction.rollback(); } catch (_e) { /* ignore */ }
      }
      res.status(500).json({ message: e.message });
    }
  });

  app.post("/api/admin/drawings", async (req, res) => {
    const b = req.body || {};
    const formatId = Number(b.formatId);
    const partNo = normalizePartNo(b.partNo);
    const drawingNo =
      b.drawingNo != null && String(b.drawingNo).trim() !== "" ? String(b.drawingNo).trim() : null;
    const drawingName = b.drawingName != null ? String(b.drawingName).trim() : null;
    const fileUrl = b.fileUrl != null ? String(b.fileUrl).trim() : null;
    const note = b.note != null ? String(b.note).trim() : null;
    const processCode = b.processCode != null && String(b.processCode).trim() !== ""
      ? String(b.processCode).trim()
      : null;
    if (!formatId || !partNo) {
      return res.status(400).json({ message: "formatId and partNo are required" });
    }
    if (!drawingNo && !fileUrl) {
      return res.status(400).json({ message: "Provide drawingNo and/or fileUrl" });
    }
    try {
      const pool = await getPool();
      const hasInputMode = await hasPointCheckInputModeColumn(pool);
      const rs = await pool.request()
        .input("formatId", sql.Int, formatId)
        .input("partNo", sql.NVarChar(100), partNo)
        .input("processCode", sql.NVarChar(50), processCode)
        .input("drawingNo", sql.NVarChar(100), drawingNo || null)
        .input("drawingName", sql.NVarChar(200), drawingName)
        .input("fileUrl", sql.NVarChar(500), fileUrl)
        .input("note", sql.NVarChar(500), note)
        .query(`
          INSERT INTO dbo.drawing_reference (format_id, part_no, process_code, drawing_no, drawing_name, file_url, note)
          OUTPUT INSERTED.drawing_ref_id AS drawingRefId
          VALUES (@formatId, @partNo, @processCode, @drawingNo, @drawingName, @fileUrl, @note)
        `);
      res.status(201).json({ drawingRefId: rs.recordset[0].drawingRefId });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });

  app.patch("/api/admin/drawings/:drawingRefId", async (req, res) => {
    const drawingRefId = Number(req.params.drawingRefId);
    const b = req.body || {};
    if (!drawingRefId) return res.status(400).json({ message: "invalid id" });
    try {
      const pool = await getPool();
      const r = pool.request().input("id", sql.BigInt, drawingRefId);
      const sets = ["updated_at = SYSDATETIME()"];
      if (b.processCode !== undefined) {
        const pc = b.processCode != null && String(b.processCode).trim() !== "" ? String(b.processCode).trim() : null;
        r.input("processCode", sql.NVarChar(50), pc);
        sets.push("process_code = @processCode");
      }
      if (b.drawingNo != null) {
        r.input("drawingNo", sql.NVarChar(100), String(b.drawingNo).trim());
        sets.push("drawing_no = @drawingNo");
      }
      if (b.drawingName !== undefined) {
        r.input("drawingName", sql.NVarChar(200), b.drawingName != null ? String(b.drawingName).trim() : null);
        sets.push("drawing_name = @drawingName");
      }
      if (b.fileUrl !== undefined) {
        r.input("fileUrl", sql.NVarChar(500), b.fileUrl != null ? String(b.fileUrl).trim() : null);
        sets.push("file_url = @fileUrl");
      }
      if (b.note !== undefined) {
        r.input("note", sql.NVarChar(500), b.note != null ? String(b.note).trim() : null);
        sets.push("note = @note");
      }
      if (b.activeFlag != null) {
        r.input("activeFlag", sql.Bit, !!b.activeFlag);
        sets.push("active_flag = @activeFlag");
      }
      if (sets.length === 1) return res.status(400).json({ message: "nothing to update" });
      const rs = await r.query(`
        UPDATE dbo.drawing_reference SET ${sets.join(", ")}
        WHERE drawing_ref_id = @id;
        SELECT @@ROWCOUNT AS n;
      `);
      if (rs.recordset[0].n === 0) return res.status(404).json({ message: "not found" });
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });

  app.delete("/api/admin/drawings/:drawingRefId", async (req, res) => {
    const drawingRefId = Number(req.params.drawingRefId);
    const formatId = Number(req.query.formatId);
    const partNo = normalizePartNo(req.query.partNo);
    if (!drawingRefId || !formatId || !partNo) {
      return res.status(400).json({ message: "drawingRefId, formatId and partNo query are required" });
    }
    try {
      const pool = await getPool();
      const row = await pool.request()
        .input("id", sql.BigInt, drawingRefId)
        .input("formatId", sql.Int, formatId)
        .input("partNo", sql.NVarChar(100), partNo)
        .query(`
          SELECT process_code AS processCode FROM dbo.drawing_reference
          WHERE drawing_ref_id = @id AND format_id = @formatId AND part_no = @partNo
        `);
      if (!row.recordset.length) return res.status(404).json({ message: "not found" });
      await pool.request()
        .input("id", sql.BigInt, drawingRefId)
        .query(`DELETE FROM dbo.drawing_reference WHERE drawing_ref_id = @id`);
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });

  app.post("/api/admin/point-checks", async (req, res) => {
    const b = req.body || {};
    const formatId = Number(b.formatId);
    const partNo = normalizePartNo(b.partNo);
    const checkCode = String(b.checkCode || "").trim().toUpperCase().slice(0, 1);
    const pointCheckText = String(b.pointCheckText || b.checkPoint || "").trim();
    const processCode = b.processCode != null && String(b.processCode).trim() !== ""
      ? String(b.processCode).trim()
      : null;
    const inputMode = String(b.inputMode || "OKNG").trim().toUpperCase();
    let criteriaMin;
    let criteriaMax;
    try {
      criteriaMin = parseNullableDecimal(b.criteriaMin, "criteriaMin");
      criteriaMax = parseNullableDecimal(b.criteriaMax, "criteriaMax");
    } catch (e) {
      return res.status(400).json({ message: e.message });
    }
    if (!formatId || !partNo || !pointCheckText || !/[A-M]/.test(checkCode)) {
      return res.status(400).json({ message: "formatId, partNo, checkCode A–M, pointCheckText are required" });
    }
    if (!["OKNG", "NUMERIC"].includes(inputMode)) {
      return res.status(400).json({ message: "inputMode must be OKNG or NUMERIC" });
    }
    if (criteriaMin != null && criteriaMax != null && criteriaMin > criteriaMax) {
      return res.status(400).json({ message: "criteriaMin must be <= criteriaMax" });
    }
    try {
      const pool = await getPool();
      const hasInputMode = await hasPointCheckInputModeColumn(pool);
      const hasCriteriaRange = await hasPointCheckCriteriaRangeColumns(pool);
      const rs = await pool.request()
        .input("formatId", sql.Int, formatId)
        .input("partNo", sql.NVarChar(100), partNo)
        .input("processCode", sql.NVarChar(50), processCode)
        .input("checkCode", sql.NChar(1), checkCode)
        .input("checkPoint", sql.NVarChar(300), pointCheckText)
        .input("criteria", sql.NVarChar(300), b.criteria != null ? String(b.criteria).trim() : null)
        .input("checkMethod", sql.NVarChar(300), b.checkMethod != null ? String(b.checkMethod).trim() : null)
        .input("note", sql.NVarChar(500), b.note != null ? String(b.note).trim() : null)
        .input("inputMode", sql.VarChar(20), inputMode)
        .input("criteriaMin", sql.Decimal(18, 4), criteriaMin)
        .input("criteriaMax", sql.Decimal(18, 4), criteriaMax)
        .query(hasInputMode
          ? `
            INSERT INTO dbo.point_check_reference
              (format_id, part_no, process_code, check_code, check_point, criteria, check_method, note, input_mode
              ${hasCriteriaRange ? ", criteria_min, criteria_max" : ""})
            OUTPUT INSERTED.point_check_ref_id AS pointCheckRefId
            VALUES (@formatId, @partNo, @processCode, @checkCode, @checkPoint, @criteria, @checkMethod, @note, @inputMode
            ${hasCriteriaRange ? ", @criteriaMin, @criteriaMax" : ""})
          `
          : `
            INSERT INTO dbo.point_check_reference
              (format_id, part_no, process_code, check_code, check_point, criteria, check_method, note
              ${hasCriteriaRange ? ", criteria_min, criteria_max" : ""})
            OUTPUT INSERTED.point_check_ref_id AS pointCheckRefId
            VALUES (@formatId, @partNo, @processCode, @checkCode, @checkPoint, @criteria, @checkMethod, @note
            ${hasCriteriaRange ? ", @criteriaMin, @criteriaMax" : ""})
          `);
      res.status(201).json({ pointCheckRefId: rs.recordset[0].pointCheckRefId });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });

  app.patch("/api/admin/point-checks/:pointCheckRefId", async (req, res) => {
    const id = Number(req.params.pointCheckRefId);
    const b = req.body || {};
    if (!id) return res.status(400).json({ message: "invalid id" });
    try {
      const pool = await getPool();
      const hasInputMode = await hasPointCheckInputModeColumn(pool);
      const hasCriteriaRange = await hasPointCheckCriteriaRangeColumns(pool);
      const r = pool.request().input("id", sql.BigInt, id);
      const sets = ["updated_at = SYSDATETIME()"];
      if (b.processCode !== undefined) {
        const pc = b.processCode != null && String(b.processCode).trim() !== "" ? String(b.processCode).trim() : null;
        r.input("processCode", sql.NVarChar(50), pc);
        sets.push("process_code = @processCode");
      }
      if (b.checkCode != null) {
        const cc = String(b.checkCode).trim().toUpperCase().slice(0, 1);
        if (!/[A-M]/.test(cc)) return res.status(400).json({ message: "checkCode must be A–M" });
        r.input("checkCode", sql.NChar(1), cc);
        sets.push("check_code = @checkCode");
      }
      if (b.pointCheckText != null) {
        r.input("checkPoint", sql.NVarChar(300), String(b.pointCheckText).trim());
        sets.push("check_point = @checkPoint");
      }
      if (b.criteria !== undefined) {
        r.input("criteria", sql.NVarChar(300), b.criteria != null ? String(b.criteria).trim() : null);
        sets.push("criteria = @criteria");
      }
      if (b.checkMethod !== undefined) {
        r.input("checkMethod", sql.NVarChar(300), b.checkMethod != null ? String(b.checkMethod).trim() : null);
        sets.push("check_method = @checkMethod");
      }
      if (b.note !== undefined) {
        r.input("note", sql.NVarChar(500), b.note != null ? String(b.note).trim() : null);
        sets.push("note = @note");
      }
      if (b.inputMode !== undefined) {
        const inputMode = String(b.inputMode || "OKNG").trim().toUpperCase();
        if (!["OKNG", "NUMERIC"].includes(inputMode)) {
          return res.status(400).json({ message: "inputMode must be OKNG or NUMERIC" });
        }
        if (hasInputMode) {
          r.input("inputMode", sql.VarChar(20), inputMode);
          sets.push("input_mode = @inputMode");
        }
      }
      if ((b.criteriaMin !== undefined || b.criteriaMax !== undefined) && hasCriteriaRange) {
        let criteriaMin;
        let criteriaMax;
        try {
          criteriaMin = b.criteriaMin !== undefined ? parseNullableDecimal(b.criteriaMin, "criteriaMin") : undefined;
          criteriaMax = b.criteriaMax !== undefined ? parseNullableDecimal(b.criteriaMax, "criteriaMax") : undefined;
        } catch (e) {
          return res.status(400).json({ message: e.message });
        }
        if (criteriaMin !== undefined && criteriaMax !== undefined && criteriaMin != null && criteriaMax != null && criteriaMin > criteriaMax) {
          return res.status(400).json({ message: "criteriaMin must be <= criteriaMax" });
        }
        if (criteriaMin !== undefined) {
          r.input("criteriaMin", sql.Decimal(18, 4), criteriaMin);
          sets.push("criteria_min = @criteriaMin");
        }
        if (criteriaMax !== undefined) {
          r.input("criteriaMax", sql.Decimal(18, 4), criteriaMax);
          sets.push("criteria_max = @criteriaMax");
        }
      }
      if (b.activeFlag != null) {
        r.input("activeFlag", sql.Bit, !!b.activeFlag);
        sets.push("active_flag = @activeFlag");
      }
      if (sets.length === 1) return res.status(400).json({ message: "nothing to update" });
      const rs = await r.query(`
        UPDATE dbo.point_check_reference SET ${sets.join(", ")}
        WHERE point_check_ref_id = @id;
        SELECT @@ROWCOUNT AS n;
      `);
      if (rs.recordset[0].n === 0) return res.status(404).json({ message: "not found" });
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });

  app.delete("/api/admin/point-checks/:pointCheckRefId", async (req, res) => {
    const id = Number(req.params.pointCheckRefId);
    const formatId = Number(req.query.formatId);
    const partNo = normalizePartNo(req.query.partNo);
    if (!id || !formatId || !partNo) {
      return res.status(400).json({ message: "pointCheckRefId, formatId and partNo query are required" });
    }
    try {
      const pool = await getPool();
      const v = await pool.request()
        .input("id", sql.BigInt, id)
        .input("formatId", sql.Int, formatId)
        .input("partNo", sql.NVarChar(100), partNo)
        .query(`
          SELECT 1 AS x FROM dbo.point_check_reference
          WHERE point_check_ref_id = @id AND format_id = @formatId AND part_no = @partNo
        `);
      if (!v.recordset.length) return res.status(404).json({ message: "not found" });
      await pool.request()
        .input("id", sql.BigInt, id)
        .query(`DELETE FROM dbo.point_check_reference WHERE point_check_ref_id = @id`);
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });

  /** Customer abbrev (links to ms_cust.cust_short_name for Check Sheet formal name) */
  app.patch("/api/admin/parts/:partNo/customer", async (req, res) => {
    const partNo = normalizePartNo(req.params.partNo);
    const formatId = Number(req.query.formatId);
    let abbrev = (req.body || {}).customerAbbrev;
    abbrev = abbrev != null ? String(abbrev).trim() : "";
    if (!formatId || !partNo) {
      return res.status(400).json({ message: "formatId query and partNo path are required" });
    }
    try {
      const pool = await getPool();
      if (abbrev === "") {
        await pool.request()
          .input("formatId", sql.Int, formatId)
          .input("partNo", sql.NVarChar(100), partNo)
          .query(`
            DELETE FROM dbo.part_customer
            WHERE format_id = @formatId AND ${sqlNormalizedPartNoExpr("part_customer")} = @partNo
          `);
        return res.json({ ok: true, customerAbbrev: null, customerName: null });
      }
      const a = abbrev.slice(0, 50);
      await pool.request()
        .input("formatId", sql.Int, formatId)
        .input("partNo", sql.NVarChar(100), partNo)
        .input("abbrev", sql.NVarChar(50), a)
        .query(`
          MERGE dbo.part_customer AS t
          USING (SELECT @formatId AS format_id, @partNo AS part_no, @abbrev AS customer_abbrev) AS s
          ON t.format_id = s.format_id AND ${sqlNormalizedPartNoExpr("t")} = s.part_no
          WHEN MATCHED THEN
            UPDATE SET customer_abbrev = s.customer_abbrev, active_flag = 1, updated_at = SYSDATETIME()
          WHEN NOT MATCHED THEN
            INSERT (format_id, part_no, customer_abbrev, active_flag)
            VALUES (s.format_id, s.part_no, s.customer_abbrev, 1);
        `);
      const customerName = await resolveCustomerNameFromAbbrev(pool, a);
      res.json({ ok: true, customerAbbrev: a, customerName });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });

  /** Update part display name on part master */
  app.patch("/api/admin/parts/:partNo/name", async (req, res) => {
    const partNo = normalizePartNo(req.params.partNo);
    const formatId = Number(req.query.formatId);
    const partName = String((req.body || {}).partName || "").trim();
    if (!formatId || !partNo || !partName) {
      return res.status(400).json({ message: "formatId query and partName body required" });
    }
    try {
      const pool = await getPool();
      const rs = await pool.request()
        .input("formatId", sql.Int, formatId)
        .input("partNo", sql.NVarChar(100), partNo)
        .input("partName", sql.NVarChar(200), partName)
        .query(`
          IF OBJECT_ID('dbo.part_master', 'U') IS NULL
          BEGIN
            THROW 50001, 'part_master table not found. Run sql/17_part_master.sql first.', 1;
          END

          UPDATE dbo.part_master
          SET part_name = @partName, active_flag = 1, updated_at = SYSDATETIME()
          WHERE format_id = @formatId
            AND UPPER(LTRIM(RTRIM(part_no))) = @partNo
          ;
          SELECT @@ROWCOUNT AS n;
        `);
      if (rs.recordset[0].n === 0) {
        await pool.request()
          .input("formatId", sql.Int, formatId)
          .input("partNo", sql.NVarChar(100), partNo)
          .input("partName", sql.NVarChar(200), partName)
          .query(`
            INSERT INTO dbo.part_master (format_id, part_no, part_name, active_flag)
            VALUES (@formatId, @partNo, @partName, 1)
          `);
        return res.json({ ok: true, created: true });
      }
      res.json({ ok: true, created: false });
    } catch (e) {
      if (isPartMasterFormatPartUniqueViolation(e)) {
        return res.status(409).json({
          message: `この Part No は既にこのフォーマットに登録されています: "${partNo}"`
        });
      }
      res.status(500).json({ message: e.message });
    }
  });

  function normalizeMachineNo(input) {
    return String(input || "").trim().slice(0, 100);
  }

  async function nextMachineDisplayOrder(pool) {
    const rs = await pool.request().query(`
      IF OBJECT_ID('dbo.machine_master', 'U') IS NULL SELECT 1 AS n
      ELSE SELECT ISNULL(MAX(display_order), 0) + 1 AS n FROM dbo.machine_master
    `);
    return rs.recordset[0].n;
  }

  /** List all machines (admin); requires sql/332_machine_master.sql */
  app.get("/api/admin/machines", async (_req, res) => {
    try {
      const pool = await getPool();
      const rs = await pool.request().query(`
        IF OBJECT_ID('dbo.machine_master', 'U') IS NULL
        BEGIN
          THROW 50001, 'machine_master table not found. Run sql/332_machine_master.sql first.', 1;
        END
        SELECT machine_master_id AS machineMasterId, machine_no AS machineNo, machine_name AS machineName,
               display_order AS displayOrder, active_flag AS activeFlag
        FROM dbo.machine_master
        ORDER BY display_order, machine_no
      `);
      res.json(rs.recordset);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });

  app.post("/api/admin/machines", async (req, res) => {
    const { machineNo, machineName, displayOrder } = req.body || {};
    const no = normalizeMachineNo(machineNo);
    const name = String(machineName || "").trim().slice(0, 200);
    if (!no || !name) {
      return res.status(400).json({ message: "machineNo and machineName are required" });
    }
    try {
      const pool = await getPool();
      let ord = displayOrder != null && String(displayOrder).trim() !== "" ? Number(displayOrder) : null;
      if (ord != null && (!Number.isInteger(ord) || ord < 0)) {
        return res.status(400).json({ message: "displayOrder must be an integer >= 0" });
      }
      if (ord == null) ord = await nextMachineDisplayOrder(pool);
      await pool.request()
        .input("machineNo", sql.NVarChar(100), no)
        .input("machineName", sql.NVarChar(200), name)
        .input("displayOrder", sql.Int, ord)
        .query(`
          IF OBJECT_ID('dbo.machine_master', 'U') IS NULL
          BEGIN
            THROW 50001, 'machine_master table not found. Run sql/332_machine_master.sql first.', 1;
          END
          INSERT INTO dbo.machine_master (machine_no, machine_name, display_order)
          VALUES (@machineNo, @machineName, @displayOrder)
        `);
      res.status(201).json({ ok: true, displayOrder: ord });
    } catch (e) {
      if (isMachineMasterUniqueViolation(e)) {
        return res.status(409).json({
          message: `この Machine No は既に登録されています: "${no}"`
        });
      }
      res.status(500).json({ message: e.message });
    }
  });

  app.patch("/api/admin/machines/:machineMasterId", async (req, res) => {
    const id = Number(req.params.machineMasterId);
    const { machineNo, machineName, displayOrder, activeFlag } = req.body || {};
    if (!id) return res.status(400).json({ message: "invalid machineMasterId" });
    const hasNo = machineNo != null;
    const hasName = machineName != null;
    const hasOrder = displayOrder != null && String(displayOrder).trim() !== "";
    const hasActive = activeFlag != null;
    if (!hasNo && !hasName && !hasOrder && !hasActive) {
      return res.status(400).json({ message: "nothing to update" });
    }
    let ordNum = null;
    if (hasOrder) {
      ordNum = Number(displayOrder);
      if (!Number.isInteger(ordNum) || ordNum < 0) {
        return res.status(400).json({ message: "displayOrder must be an integer >= 0" });
      }
    }
    try {
      const pool = await getPool();
      const reqSql = pool.request().input("id", sql.Int, id);
      const sets = ["updated_at = SYSDATETIME()"];
      if (hasNo) {
        const no = normalizeMachineNo(machineNo);
        if (!no) return res.status(400).json({ message: "machineNo cannot be empty" });
        reqSql.input("machineNo", sql.NVarChar(100), no);
        sets.push("machine_no = @machineNo");
      }
      if (hasName) {
        const name = String(machineName).trim().slice(0, 200);
        if (!name) return res.status(400).json({ message: "machineName cannot be empty" });
        reqSql.input("machineName", sql.NVarChar(200), name);
        sets.push("machine_name = @machineName");
      }
      if (hasOrder) {
        reqSql.input("displayOrder", sql.Int, ordNum);
        sets.push("display_order = @displayOrder");
      }
      if (hasActive) {
        reqSql.input("activeFlag", sql.Bit, !!activeFlag);
        sets.push("active_flag = @activeFlag");
      }
      const rs = await reqSql.query(`
        IF OBJECT_ID('dbo.machine_master', 'U') IS NULL
        BEGIN
          THROW 50001, 'machine_master table not found. Run sql/332_machine_master.sql first.', 1;
        END
        UPDATE dbo.machine_master SET ${sets.join(", ")}
        WHERE machine_master_id = @id;
        SELECT @@ROWCOUNT AS n;
      `);
      if (!rs.recordset.length || rs.recordset[0].n === 0) {
        return res.status(404).json({ message: "not found" });
      }
      res.json({ ok: true });
    } catch (e) {
      if (isMachineMasterUniqueViolation(e)) {
        const dupNo = hasNo ? normalizeMachineNo(machineNo) : "";
        return res.status(409).json({
          message: dupNo
            ? `この Machine No は既に他の行で使用されています: "${dupNo}"`
            : "この Machine No は既に他の行で使用されています。"
        });
      }
      res.status(500).json({ message: e.message });
    }
  });

  app.delete("/api/admin/machines/:machineMasterId", async (req, res) => {
    const id = Number(req.params.machineMasterId);
    if (!id) return res.status(400).json({ message: "invalid machineMasterId" });
    try {
      const pool = await getPool();
      const rs = await pool.request()
        .input("id", sql.Int, id)
        .query(`
          IF OBJECT_ID('dbo.machine_master', 'U') IS NULL
          BEGIN
            THROW 50001, 'machine_master table not found. Run sql/332_machine_master.sql first.', 1;
          END
          DELETE FROM dbo.machine_master WHERE machine_master_id = @id;
          SELECT @@ROWCOUNT AS n;
        `);
      if (rs.recordset[0].n === 0) return res.status(404).json({ message: "not found" });
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });

  function normalizePicNo(input) {
    return String(input || "").trim().slice(0, 100);
  }

  function normalizeLoginId(input) {
    if (input == null) return null;
    return String(input).trim().slice(0, 100);
  }

  async function nextPicDisplayOrder(pool) {
    const rs = await pool.request().query(`
      IF OBJECT_ID('dbo.pic_master', 'U') IS NULL SELECT 1 AS n
      ELSE SELECT ISNULL(MAX(display_order), 0) + 1 AS n FROM dbo.pic_master
    `);
    return rs.recordset[0].n;
  }

  /** List all PICs (admin); requires sql/333_pic_master.sql */
  app.get("/api/admin/pics", async (_req, res) => {
    try {
      const pool = await getPool();
      const rs = await pool.request().query(`
        IF OBJECT_ID('dbo.pic_master', 'U') IS NULL
        BEGIN
          THROW 50001, 'pic_master table not found. Run sql/333_pic_master.sql first.', 1;
        END
        IF COL_LENGTH('dbo.pic_master', 'check_sheet_flag') IS NULL
          SELECT pic_master_id AS picMasterId, pic_no AS picNo, pic_name AS picName,
                 display_order AS displayOrder, active_flag AS activeFlag,
                 CAST(1 AS BIT) AS checkSheetFlag,
                 CASE WHEN COL_LENGTH('dbo.pic_master', 'master_flag') IS NULL
                   THEN CAST(0 AS BIT) ELSE master_flag END AS masterFlag,
                 CASE WHEN COL_LENGTH('dbo.pic_master', 'login_id') IS NULL
                   THEN CAST(N'' AS NVARCHAR(100)) ELSE login_id END AS loginId
          FROM dbo.pic_master
          ORDER BY display_order, pic_no;
        ELSE
          SELECT pic_master_id AS picMasterId, pic_no AS picNo, pic_name AS picName,
                 display_order AS displayOrder, active_flag AS activeFlag,
                 check_sheet_flag AS checkSheetFlag,
                 CASE WHEN COL_LENGTH('dbo.pic_master', 'master_flag') IS NULL
                   THEN CAST(0 AS BIT) ELSE master_flag END AS masterFlag,
                 CASE WHEN COL_LENGTH('dbo.pic_master', 'login_id') IS NULL
                   THEN CAST(N'' AS NVARCHAR(100)) ELSE login_id END AS loginId
          FROM dbo.pic_master
          ORDER BY display_order, pic_no;
      `);
      res.json(rs.recordset);
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });

  app.post("/api/admin/pics", async (req, res) => {
    const { picNo, picName, displayOrder, checkSheetFlag, masterFlag, loginId } = req.body || {};
    const no = normalizePicNo(picNo);
    const name = String(picName || "").trim().slice(0, 200);
    const lid = loginId != null ? normalizeLoginId(loginId) : "";
    if (!no || !name) {
      return res.status(400).json({ message: "picNo and picName are required" });
    }
    if (lid == null) {
      return res.status(400).json({ message: "loginId is invalid" });
    }
    try {
      const pool = await getPool();
      let ord = displayOrder != null && String(displayOrder).trim() !== "" ? Number(displayOrder) : null;
      if (ord != null && (!Number.isInteger(ord) || ord < 0)) {
        return res.status(400).json({ message: "displayOrder must be an integer >= 0" });
      }
      if (ord == null) ord = await nextPicDisplayOrder(pool);
      const csFlag = checkSheetFlag != null ? !!checkSheetFlag : false;
      const mFlag = masterFlag != null ? !!masterFlag : false;
      await pool.request()
        .input("picNo", sql.NVarChar(100), no)
        .input("picName", sql.NVarChar(200), name)
        .input("displayOrder", sql.Int, ord)
        .input("checkSheetFlag", sql.Bit, csFlag)
        .input("masterFlag", sql.Bit, mFlag)
        .input("loginId", sql.NVarChar(100), lid)
        .query(`
          IF OBJECT_ID('dbo.pic_master', 'U') IS NULL
          BEGIN
            THROW 50001, 'pic_master table not found. Run sql/333_pic_master.sql first.', 1;
          END
          IF COL_LENGTH('dbo.pic_master', 'check_sheet_flag') IS NULL
            AND COL_LENGTH('dbo.pic_master', 'master_flag') IS NULL
          BEGIN
            INSERT INTO dbo.pic_master (pic_no, pic_name, display_order)
            VALUES (@picNo, @picName, @displayOrder);
          END
          ELSE IF COL_LENGTH('dbo.pic_master', 'master_flag') IS NULL
          BEGIN
            INSERT INTO dbo.pic_master (pic_no, pic_name, display_order, check_sheet_flag)
            VALUES (@picNo, @picName, @displayOrder, @checkSheetFlag);
          END
          ELSE IF COL_LENGTH('dbo.pic_master', 'check_sheet_flag') IS NULL
          BEGIN
            INSERT INTO dbo.pic_master (pic_no, pic_name, display_order, master_flag)
            VALUES (@picNo, @picName, @displayOrder, @masterFlag);
          END
          ELSE IF COL_LENGTH('dbo.pic_master', 'login_id') IS NULL
          BEGIN
            INSERT INTO dbo.pic_master (pic_no, pic_name, display_order, check_sheet_flag, master_flag)
            VALUES (@picNo, @picName, @displayOrder, @checkSheetFlag, @masterFlag);
          END
          ELSE
          BEGIN
            INSERT INTO dbo.pic_master (pic_no, pic_name, display_order, check_sheet_flag, master_flag, login_id)
            VALUES (@picNo, @picName, @displayOrder, @checkSheetFlag, @masterFlag, @loginId);
          END
        `);
      res.status(201).json({ ok: true, displayOrder: ord });
    } catch (e) {
      if (isPicMasterLoginIdUniqueViolation(e)) {
        return res.status(409).json({
          message: lid ? `この Login ID は既に登録されています: "${lid}"` : "この Login ID は既に登録されています。"
        });
      }
      if (isPicMasterUniqueViolation(e)) {
        return res.status(409).json({
          message: `この PIC No は既に登録されています: "${no}"`
        });
      }
      res.status(500).json({ message: e.message });
    }
  });

  app.patch("/api/admin/pics/:picMasterId", async (req, res) => {
    const id = Number(req.params.picMasterId);
    const { picNo, picName, displayOrder, activeFlag, checkSheetFlag, masterFlag, loginId } = req.body || {};
    if (!id) return res.status(400).json({ message: "invalid picMasterId" });
    const hasNo = picNo != null;
    const hasName = picName != null;
    const hasOrder = displayOrder != null && String(displayOrder).trim() !== "";
    const hasActive = activeFlag != null;
    const hasCheckSheet = checkSheetFlag != null;
    const hasMaster = masterFlag != null;
    const hasLoginId = loginId != null;
    if (!hasNo && !hasName && !hasOrder && !hasActive && !hasCheckSheet && !hasMaster && !hasLoginId) {
      return res.status(400).json({ message: "nothing to update" });
    }
    let ordNum = null;
    if (hasOrder) {
      ordNum = Number(displayOrder);
      if (!Number.isInteger(ordNum) || ordNum < 0) {
        return res.status(400).json({ message: "displayOrder must be an integer >= 0" });
      }
    }
    try {
      const pool = await getPool();
      const reqSql = pool.request().input("id", sql.Int, id);
      const sets = ["updated_at = SYSDATETIME()"];
      if (hasNo) {
        const no = normalizePicNo(picNo);
        if (!no) return res.status(400).json({ message: "picNo cannot be empty" });
        reqSql.input("picNo", sql.NVarChar(100), no);
        sets.push("pic_no = @picNo");
      }
      if (hasName) {
        const n = String(picName).trim().slice(0, 200);
        if (!n) return res.status(400).json({ message: "picName cannot be empty" });
        reqSql.input("picName", sql.NVarChar(200), n);
        sets.push("pic_name = @picName");
      }
      if (hasOrder) {
        reqSql.input("displayOrder", sql.Int, ordNum);
        sets.push("display_order = @displayOrder");
      }
      if (hasActive) {
        reqSql.input("activeFlag", sql.Bit, !!activeFlag);
        sets.push("active_flag = @activeFlag");
      }
      if (hasCheckSheet) {
        reqSql.input("checkSheetFlag", sql.Bit, !!checkSheetFlag);
        sets.push("check_sheet_flag = @checkSheetFlag");
      }
      if (hasMaster) {
        reqSql.input("masterFlag", sql.Bit, !!masterFlag);
        sets.push("master_flag = @masterFlag");
      }
      if (hasLoginId) {
        const lid = normalizeLoginId(loginId);
        if (lid == null) return res.status(400).json({ message: "loginId is invalid" });
        reqSql.input("loginId", sql.NVarChar(100), lid);
        sets.push("login_id = @loginId");
      }
      const rs = await reqSql.query(`
        IF OBJECT_ID('dbo.pic_master', 'U') IS NULL
        BEGIN
          THROW 50001, 'pic_master table not found. Run sql/333_pic_master.sql first.', 1;
        END
        IF COL_LENGTH('dbo.pic_master', 'check_sheet_flag') IS NULL AND (${hasCheckSheet ? 1 : 0}) = 1
        BEGIN
          THROW 50002, 'check_sheet_flag column not found. Run sql/334_pic_master_check_sheet_flag.sql first.', 1;
        END
        IF COL_LENGTH('dbo.pic_master', 'master_flag') IS NULL AND (${hasMaster ? 1 : 0}) = 1
        BEGIN
          THROW 50003, 'master_flag column not found. Run sql/335_pic_master_master_flag.sql first.', 1;
        END
        IF COL_LENGTH('dbo.pic_master', 'login_id') IS NULL AND (${hasLoginId ? 1 : 0}) = 1
        BEGIN
          THROW 50004, 'login_id column not found. Run sql/336_pic_master_login_id.sql first.', 1;
        END
        UPDATE dbo.pic_master SET ${sets.join(", ")}
        WHERE pic_master_id = @id;
        SELECT @@ROWCOUNT AS n;
      `);
      if (!rs.recordset.length || rs.recordset[0].n === 0) {
        return res.status(404).json({ message: "not found" });
      }
      res.json({ ok: true });
    } catch (e) {
      if (isPicMasterLoginIdUniqueViolation(e)) {
        const dupId = hasLoginId ? normalizeLoginId(loginId) : "";
        return res.status(409).json({
          message: dupId
            ? `この Login ID は既に他の行で使用されています: "${dupId}"`
            : "この Login ID は既に他の行で使用されています。"
        });
      }
      if (isPicMasterUniqueViolation(e)) {
        const dupNo = hasNo ? normalizePicNo(picNo) : "";
        return res.status(409).json({
          message: dupNo
            ? `この PIC No は既に他の行で使用されています: "${dupNo}"`
            : "この PIC No は既に他の行で使用されています。"
        });
      }
      res.status(500).json({ message: e.message });
    }
  });

  app.delete("/api/admin/pics/:picMasterId", async (req, res) => {
    const id = Number(req.params.picMasterId);
    if (!id) return res.status(400).json({ message: "invalid picMasterId" });
    try {
      const pool = await getPool();
      const rs = await pool.request()
        .input("id", sql.Int, id)
        .query(`
          IF OBJECT_ID('dbo.pic_master', 'U') IS NULL
          BEGIN
            THROW 50001, 'pic_master table not found. Run sql/333_pic_master.sql first.', 1;
          END
          DELETE FROM dbo.pic_master WHERE pic_master_id = @id;
          SELECT @@ROWCOUNT AS n;
        `);
      if (rs.recordset[0].n === 0) return res.status(404).json({ message: "not found" });
      res.json({ ok: true });
    } catch (e) {
      res.status(500).json({ message: e.message });
    }
  });
}

module.exports = { registerAdminRoutes };
