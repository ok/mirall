// The command's own English for the back end's error codes. A test holds the table complete.
const TEXT: &[(&str, &str)] = &[
    ("AVATAR_TOO_LARGE", "That image is too large to use as a profile picture. Choose a smaller one."),
    ("BACKUP_CORRUPT", "This backup is damaged and can't be restored. Try an older backup."),
    ("BACKUP_FOREIGN_IDENTITY", "This folder holds someone else's backup. Choose another folder."),
    ("BACKUP_FOREIGN_REPO", "This folder holds a different Mirall backup than the one set up here. Choose the folder again."),
    ("BACKUP_KEY_MISSING", "This backup can't be opened: its folder is incomplete."),
    ("BACKUP_OTHER_DEVICE_WRITING", "Another computer is backing up into this folder. Use a separate folder for each computer."),
    ("BACKUP_TARGET_DENIED", "Mirall isn't allowed to write to the backup folder. Check its permissions."),
    ("BACKUP_TARGET_FULL", "The backup folder's drive is full."),
    ("BACKUP_TARGET_NOT_EMPTY", "This folder already holds other files. Choose an empty folder for the backup, or create a new one."),
    ("BACKUP_TARGET_OFFLINE", "The backup folder isn't available. Connect the drive or network share, then try again."),
    ("CREATOR_DIVERGENCE_UNRESOLVED", "Approvals are paused while the owner identity conflict is unresolved."),
    ("DOWNLOAD_FAILED", "The transfer failed."),
    ("DOWNLOAD_FOLDER_INVALID", "Mirall can't use this folder. It may have been moved or removed, or Mirall can't write to it."),
    ("DOWNLOAD_FOLDER_OVERLAPS_MOUNT", "This folder overlaps a folder you share or mirror. Downloads there would be published to your peers; choose a different folder."),
    ("DRIVE_NOT_FOUND", "This space isn't ready yet. Try again in a moment."),
    ("ECANCELLED", "Cancelled."),
    ("EHASHMISMATCH", "The file's content did not match what was shared."),
    ("EIO", "The file could not be read or written."),
    ("EOWNERSHIP", "You haven't been approved for this space yet, so you can't share into it."),
    ("EPATH", "That path can't be used."),
    ("ETARGETCHANGED", "The file changed while Mirall was working on it. Try again."),
    ("FILE_ALREADY_SHARED", "This file is already shared here under another name. Choose a different file."),
    ("FILE_NOT_ON_DEVICE", "This file isn't on this computer yet."),
    ("FILE_SOURCE_MISSING", "Mirall lost track of this file on disk, so it isn't shared any more."),
    ("IDENTITY_AWAITING_KEY", "Mirall is waiting for its key. Open Mirall to unlock it."),
    ("IDENTITY_NO_KEK", "Mirall has no key to open its data with. Open Mirall to unlock it."),
    ("IDENTITY_PROVIDER_MISMATCH", "The stored key does not belong to this data. Open Mirall to recover."),
    ("IDENTITY_UNLOCK_FAILED", "The stored key did not open Mirall's data. Open Mirall to recover."),
    ("INVALID_ARGUMENT", "Mirall refused a value this command sent."),
    ("INVALID_INVITE", "That invite code is not valid."),
    ("INVITE_EXPIRED", "This invite has expired. Ask for a new one."),
    ("INVITE_INVALID", "That invite code is not valid."),
    ("LAST_OWNER", "A space needs an owner. Make someone else an owner first."),
    ("LEAVE_IN_PROGRESS", "Mirall is still finishing your last leave of this space. Try again in a moment."),
    ("LOOSE_FILE_LIMIT", "You can share up to 100 single files in each space. To share more, put them in a folder and share the folder."),
    ("MANAGED_LOCKED", "This setting is managed by your organization."),
    ("MANAGED_UNAVAILABLE", "Your organization's configuration couldn't be read. Try again."),
    ("MEMBER_SENIOR", "An owner who was an owner before you decided this. Only they can change it."),
    ("MOUNT_CONTAINS_DOWNLOADS", "This folder contains a folder Mirall downloads into. Downloads there would be published to your peers; choose a different folder."),
    ("MOUNT_FORBIDDEN_APP_DATA", "This is Mirall's own data folder and can't be shared."),
    ("MOUNT_FORBIDDEN_CLOUD_SYNC", "Cloud-synced folders (Dropbox, iCloud, OneDrive and the like) can't be shared. Choose a folder outside the cloud-sync area."),
    ("MOUNT_FORBIDDEN_PERSONAL_ROOT", "This is a top-level personal folder (Home, Desktop, Documents or Downloads). Choose or create a subfolder inside it instead."),
    ("MOUNT_FORBIDDEN_SYSTEM", "System folders can't be shared. Choose a folder in your home directory."),
    ("MOUNT_FORBIDDEN_WIN_RESERVED", "This path uses a name reserved by Windows. Choose a different folder."),
    ("MOUNT_INSIDE_DOWNLOADS", "This is inside your downloads folder. Choose a location outside it."),
    ("MOUNT_INSIDE_SELF", "This folder is inside another shared folder. Choose a different folder."),
    ("MOUNT_NOT_ON_DEVICE", "This folder isn't set up on this computer yet."),
    ("MOUNT_NOT_WRITABLE", "Mirall can't write to this folder. Check its permissions or choose another."),
    ("MOUNT_OVERLAPS", "This folder is already being shared or mirrored. Choose a different folder."),
    ("MOUNT_PATH_MISSING", "Name a folder that exists."),
    ("NOT_AN_OWNER", "Only an owner of this space can do that."),
    ("NOT_AUTHORIZED", "Mirall refused this: it is not allowed for this client, or not in Mirall's current state."),
    ("NOT_A_MEMBER", "You can only invite others once you've been approved for this space."),
    ("NOT_FOUND", "Mirall did not find that."),
    ("PEER_NOT_AVAILABLE", "The other computer is not connected right now."),
    ("PREPARE_FAILED", "Mirall could not prepare the file for sharing."),
    ("PREVIEW_CANCELLED", "Cancelled."),
    ("PROTOCOL_MISMATCH", "Mirall is running another version than this command."),
    ("PUBLISH_STALLED", "Mirall stopped adding a file because reading it made no progress. Check the drive or network share, then add it again."),
    ("RECOVERY_FILE_INVALID", "This backup's key can't be read by this version of Mirall."),
    ("RELAY_SEED_NEEDS_APP", "The stored relay secret is in a form only the app can open. Open Mirall once, then try again."),
    ("REMOVABLE_OR_NETWORK", "This folder is on a removable or network drive."),
    ("RESTORE_HELD", "Available once Mirall has checked with the people you share with."),
    ("REVEAL_REFUSED", "This location can't be opened from here."),
    ("SERVICE_NOT_STARTED", "Mirall couldn't start its sharing service."),
    ("SHARE_FILE_LIMIT", "Shared folders are limited to 50,000 files. Choose a smaller folder, or split it into several shares."),
    ("SHARE_MODE_UNSUPPORTED", "This folder was shared in a way this version of Mirall can't open."),
    ("SHARE_LIST_UNREAD", "This folder's file list can't be read in full yet, so nothing was downloaded. Try again in a moment."),
    ("SHARE_NAME_COLLISION", "Another folder in this space already uses that name."),
    ("SHARE_NAME_INVALID", "That name can't be used. Try a shorter one without slashes."),
    ("SHARE_NOT_FOUND", "That folder isn't in this space any more; the owner may have removed it."),
    ("SOURCE_CHANGED", "The file changed while Mirall was reading it. Try again."),
    ("SOURCE_FOLDER_MISSING", "Mirall can't find this folder on disk."),
    ("SOURCE_NOT_ON_DISK", "This item isn't saved to disk yet. Save it first, then share it."),
    ("SPACE_EXISTS", "This space is already on this computer."),
    ("SPACE_NOT_FOUND", "That space isn't on this computer any more."),
    ("SPACE_UNSUPPORTED", "This space was created by a much older version of Mirall and can no longer be used."),
    ("TCC_GATED", "macOS has not allowed Mirall to read this folder. Allow it in System Settings, Privacy & Security."),
    ("TIMEOUT", "Mirall took too long to answer. Try again in a moment."),
    ("TRANSFER_CHECKSUM", "The file integrity check failed."),
    ("TRANSFER_DEST_UNAVAILABLE", "The download folder is unavailable."),
    ("TRANSFER_DISK_FULL", "The disk is full."),
    ("TRANSFER_IN_PROGRESS", "A transfer of this file is already under way."),
    ("TRANSFER_NETWORK", "A network error stopped the transfer."),
    ("TRANSFER_NOT_FOUND", "There is no such transfer."),
    ("TRANSFER_PERMISSION", "Permission denied."),
    ("TRANSFER_REMOVED", "The file is no longer shared by its owner."),
    ("TRANSFER_RENAME_FAILED", "The download could not be finished."),
    ("TWIN_CONNECTED", "Quit Mirall on the other computer first. It is still connected."),
    ("TWIN_STOPPED", "Paused while your identity runs on another computer. See mirall status, and mirall profile keep-this-computer."),
    ("UNKNOWN", "Mirall failed without saying why."),
    ("UPLOAD_FAILED", "Sharing the file failed."),
    ("WORKER_STARTED_ELSEWHERE", "Mirall's back end was started outside Mirall. Restart it there to apply this."),
    ("WORKER_UNAVAILABLE", "Mirall's back end isn't available."),
    ("WRONG_PASSPHRASE", "That passphrase doesn't open this backup. Check it and try again."),
];

pub fn known(code: &str) -> Option<&'static str> {
    TEXT.iter().find(|(known, _)| *known == code).map(|(_, text)| *text)
}

// The back end's own sentence says which value it refused, which the table's cannot.
const WITH_DETAIL: &[&str] = &["INVALID_ARGUMENT", "NOT_AUTHORIZED", "NOT_FOUND", "UNKNOWN"];

pub fn for_code(code: &str, detail: &str) -> String {
    match known(code) {
        Some(text) if WITH_DETAIL.contains(&code) && !detail.is_empty() => format!("{text} ({detail})"),
        Some(text) => text.to_string(),
        None if detail.is_empty() => format!("Mirall failed with {code}."),
        None => format!("{detail} ({code})"),
    }
}

pub fn locked(code: Option<&str>) -> String {
    let why = match code {
        Some("IDENTITY_AWAITING_KEY") | None => "it is waiting for its key",
        Some(_) => "the stored key did not open its data",
    };
    format!("Mirall is locked: {why}. Open Mirall to unlock it; this command takes no key.")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ops;

    #[test]
    fn every_error_code_has_text() {
        let missing: Vec<&str> = ops::ERROR_CODES.iter().copied().filter(|code| known(code).is_none()).collect();
        assert!(missing.is_empty(), "no text for {missing:?}");
        let stray: Vec<&str> = TEXT.iter().map(|(code, _)| *code).filter(|code| !ops::ERROR_CODES.contains(code)).collect();
        assert!(stray.is_empty(), "text for codes the contract does not hold: {stray:?}");
    }
}
