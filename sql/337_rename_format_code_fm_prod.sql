USE [QCCHECK];
GO

/* Rename format code shown in Master Format dropdown / Parts List filenames.
   Existing format_id and related data are preserved. */

UPDATE dbo.format_master
SET format_code = N'FM-PROD-CS-001-00'
WHERE format_code = N'FM-ASB-CS-001-00';
GO
