USE [QCCHECK];
GO

/*
  Production: Check Sheet resolves Customer formal name from ms_cust.
  Creates a synonym in QCCHECK only — does not modify ms_cust data.

  Production ERP DB: hana.yanjin
  Dev ERP DB (local): hana.yanjin_dev
*/

IF OBJECT_ID(N'dbo.ms_cust', N'SN') IS NOT NULL
  DROP SYNONYM dbo.ms_cust;
GO

IF OBJECT_ID(N'dbo.ms_cust', N'U') IS NULL AND OBJECT_ID(N'dbo.ms_cust', N'V') IS NULL
BEGIN
  -- Production (same SQL instance):
  CREATE SYNONYM dbo.ms_cust FOR [hana.yanjin].dbo.ms_cust;

  -- Dev example (if needed instead):
  -- CREATE SYNONYM dbo.ms_cust FOR [hana.yanjin_dev].dbo.ms_cust;

  -- Linked server example:
  -- CREATE SYNONYM dbo.ms_cust FOR [ERP_LINK].[hana.yanjin].dbo.ms_cust;
END
GO

-- Smoke test (should return rows):
-- SELECT TOP 5 cust_code, cust_short_name, cust_name FROM dbo.ms_cust;
GO
