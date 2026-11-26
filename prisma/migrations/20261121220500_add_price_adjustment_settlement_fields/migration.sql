-- AlterTable: حقول التسوية اليدوية الموثقة لفروقات الأسعار
ALTER TABLE `PriceAdjustment` ADD COLUMN `settlementMethod` VARCHAR(191) NULL,
    ADD COLUMN `settlementRef` VARCHAR(191) NULL,
    ADD COLUMN `settledById` INTEGER NULL,
    ADD COLUMN `settledAt` DATETIME(3) NULL;
