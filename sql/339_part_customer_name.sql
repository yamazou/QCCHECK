USE [QCCHECK];
GO

/* Revert: drop part_customer.customer_name (formal name comes from hana.yanjin_dev.dbo.ms_cust). */

IF COL_LENGTH('dbo.part_customer', 'customer_name') IS NOT NULL
BEGIN
    ALTER TABLE dbo.part_customer
      DROP COLUMN customer_name;
END
GO
