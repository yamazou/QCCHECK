USE [hana.yanjin];
GO

/* PIC rows with check_sheet_flag = 1 appear in Check Sheet PIC dropdown. */

IF COL_LENGTH('dbo.pic_master', 'check_sheet_flag') IS NULL
BEGIN
    ALTER TABLE dbo.pic_master
        ADD check_sheet_flag BIT NOT NULL
            CONSTRAINT DF_pic_master_check_sheet_flag DEFAULT (0);
END
GO

/* Keep existing PICs visible in Check Sheet until admin changes flags. */
UPDATE dbo.pic_master
SET check_sheet_flag = 1
WHERE check_sheet_flag = 0;
GO
