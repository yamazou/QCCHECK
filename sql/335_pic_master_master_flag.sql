USE [hana.yanjin];
GO

/* PIC rows with master_flag = 1 may access Master pages (Parts / Machine / PIC Master). */

IF COL_LENGTH('dbo.pic_master', 'master_flag') IS NULL
BEGIN
    ALTER TABLE dbo.pic_master
        ADD master_flag BIT NOT NULL
            CONSTRAINT DF_pic_master_master_flag DEFAULT (0);
END
GO

/* Grant Master access to all PIC rows. */
UPDATE dbo.pic_master
SET master_flag = 1
WHERE master_flag = 0;
GO
