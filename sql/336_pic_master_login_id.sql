USE [hana.yanjin];
GO

/* Login ID for application sign-in (blank allowed for bootstrap default login). */

IF COL_LENGTH('dbo.pic_master', 'login_id') IS NULL
BEGIN
    ALTER TABLE dbo.pic_master
        ADD login_id NVARCHAR(100) NOT NULL
            CONSTRAINT DF_pic_master_login_id DEFAULT (N'');
END
GO

IF NOT EXISTS (
    SELECT 1 FROM sys.indexes
    WHERE name = 'UQ_pic_master_login_id_nonempty'
      AND object_id = OBJECT_ID('dbo.pic_master')
)
BEGIN
    SET QUOTED_IDENTIFIER ON;
    CREATE UNIQUE NONCLUSTERED INDEX UQ_pic_master_login_id_nonempty
        ON dbo.pic_master (login_id)
        WHERE login_id <> N'';
END
GO

/* Bootstrap: one active Master user with blank Login ID so sign-in works before IDs are assigned. */
IF NOT EXISTS (
    SELECT 1 FROM dbo.pic_master
    WHERE active_flag = 1
      AND master_flag = 1
      AND LTRIM(RTRIM(ISNULL(login_id, N''))) = N''
)
BEGIN
    UPDATE dbo.pic_master
    SET login_id = N'',
        master_flag = 1
    WHERE pic_master_id = (
        SELECT TOP 1 pic_master_id
        FROM dbo.pic_master
        WHERE active_flag = 1
        ORDER BY CASE WHEN master_flag = 1 THEN 0 ELSE 1 END, display_order, pic_no
    );
END
GO
