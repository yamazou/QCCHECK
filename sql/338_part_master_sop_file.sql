USE [QCCHECK];
GO

/* SOP document URL per part (opened from Check Sheet Point Check panel). */

IF COL_LENGTH('dbo.part_master', 'sop_file_url') IS NULL
BEGIN
    ALTER TABLE dbo.part_master
      ADD sop_file_url NVARCHAR(500) NULL;
END
GO
