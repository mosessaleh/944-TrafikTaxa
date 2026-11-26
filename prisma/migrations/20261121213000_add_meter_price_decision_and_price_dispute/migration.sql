-- AlterTable: أعمدة قرار سعر العداد (ثلاث قيم منفصلة: المقدر/السائق/النهائي)
ALTER TABLE `Ride` ADD COLUMN `finalPrice` DOUBLE NULL,
    ADD COLUMN `finalPriceOre` INTEGER NULL,
    ADD COLUMN `priceDifferenceOre` INTEGER NULL,
    ADD COLUMN `meterPriceDecision` VARCHAR(191) NULL,
    ADD COLUMN `meterPriceDecidedAt` DATETIME(3) NULL;

-- CreateTable: قضايا مراجعة سعر العداد الإدارية
CREATE TABLE `PriceDispute` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `rideId` INTEGER NOT NULL,
    `userId` INTEGER NOT NULL,
    `driverId` INTEGER NULL,
    `estimatedPriceOre` INTEGER NOT NULL,
    `driverPriceOre` INTEGER NOT NULL,
    `customerPriceOre` INTEGER NULL,
    `finalPriceOre` INTEGER NULL,
    `differenceOre` INTEGER NOT NULL,
    `decision` VARCHAR(191) NOT NULL DEFAULT 'DISPUTED',
    `customerReply` VARCHAR(191) NULL,
    `adminNotes` VARCHAR(191) NULL,
    `resolvedById` INTEGER NULL,
    `resolvedAt` DATETIME(3) NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updatedAt` DATETIME(3) NOT NULL,

    INDEX `PriceDispute_decision_idx`(`decision`),
    INDEX `PriceDispute_rideId_idx`(`rideId`),
    INDEX `PriceDispute_createdAt_idx`(`createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `PriceDispute` ADD CONSTRAINT `PriceDispute_rideId_fkey` FOREIGN KEY (`rideId`) REFERENCES `Ride`(`id`) ON DELETE RESTRICT ON UPDATE CASCADE;
