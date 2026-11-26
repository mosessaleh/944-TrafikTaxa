-- AlterTable: تسجيل المبلغ النقدي المستلم فعلياً
ALTER TABLE `Ride` ADD COLUMN `cashReceivedOre` INTEGER NULL;

-- CreateIndex: قضية سعر واحدة نشطة لكل رحلة (منع تكرار القضايا بالسباق)
CREATE UNIQUE INDEX `PriceDispute_rideId_key` ON `PriceDispute`(`rideId`);

-- CreateTable: سجل تصحيحات الأسعار الإدارية (لا مسح للسجل المحاسبي)
CREATE TABLE `PriceAdjustment` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `rideId` INTEGER NOT NULL,
    `invoiceId` INTEGER NULL,
    `disputeId` INTEGER NULL,
    `previousAmountOre` INTEGER NOT NULL,
    `newAmountOre` INTEGER NOT NULL,
    `differenceOre` INTEGER NOT NULL,
    `kind` VARCHAR(191) NOT NULL,
    `status` VARCHAR(191) NOT NULL DEFAULT 'OPEN',
    `reason` VARCHAR(191) NULL,
    `adminId` INTEGER NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `PriceAdjustment_rideId_idx`(`rideId`),
    INDEX `PriceAdjustment_status_idx`(`status`),
    INDEX `PriceAdjustment_kind_idx`(`kind`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `PriceAdjustment` ADD CONSTRAINT `PriceAdjustment_rideId_fkey` FOREIGN KEY (`rideId`) REFERENCES `Ride`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
