import { MAX_DRIVES } from "../../../common/utility"

// "Insert Blank Disk" has to hand the bay a media family that bay can take.
// The IIgs slot-5 connectors (drive indices 4 and 5) are Sony 3.5" mechanisms,
// and canDriveTakeImage() rejects a 5.25" WOZ for them, so
// handleSetDiskFromFile() rerouted the image to the default drive - which is why
// "Insert Blank Disk" on S5 used to insert blank.woz into S6D1 instead.
// The 3.5" bays get their own empty 800 KB ProDOS image, so the blank disk lands
// in the drive that was actually clicked and the panel shows blank.2mg.
export const BLANK_525_DISK = "blank.woz"
export const BLANK_35_DISK = "blank.2mg"

export const getBlankDiskFilename = (driveIndex: number) =>
  driveIndex >= 4 && driveIndex < MAX_DRIVES ? BLANK_35_DISK : BLANK_525_DISK
