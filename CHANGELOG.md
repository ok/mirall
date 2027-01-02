# Changelog

All notable changes to Mirall are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and Mirall adheres
to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

Entries describe changes you'll notice as a user. Internal refactors,
build-pipeline tweaks, and dependency bumps that don't change how the app
behaves are intentionally omitted. Releases that contained only such
changes do not appear here.

## v1.17.0

### Unreleased

### Changed

- **Mirall opens with its logo instead of a line of text.** When a start
  takes more than a second the logo's dot turns like a combination lock, so
  it no longer looks like a hang. If it takes unusually long, Mirall links
  to help.

## v1.16.1

### Unreleased

Mirall copes better with large folders and slow connections, is back online
soon after your computer wakes, and starts on Linux systems that lack
desktop tools.

### Fixed

- **A backup warning about lost spaces lasts a week, as intended.** If the
  last good backup was more than a week old, the warning went away minutes
  later, and Restore then suggested a backup without the lost spaces.
- **Mirall starts without an error on Linux systems missing desktop tools.**
  The AppImage failed on `update-desktop-database` or `xdg-mime` when they
  were not installed. It does not need them.
- **Mirall no longer freezes after a letter-case rename in a big shared
  folder.** Renaming `photos` to `Photos`, or many `.JPG` files to `.jpg`,
  could leave Mirall unresponsive for many seconds on macOS and Windows.
- **Saved diagnostics hide folder names that contain a space.** Only the
  part of a path before the first space was removed, so a surname or a
  client's name could stay in the file.
- **People you share with see you online soon after your computer wakes.**
  After more than about a minute of sleep you could stay offline to them for
  up to about 11 minutes, and new files waited just as long.
- **Changing a copy of a shared file no longer blocks the original.** After
  you edited or deleted a copy, nobody could download the untouched original
  until you restarted Mirall or up to a day had passed.
- **Undoing an edit makes a small file downloadable again.** If someone
  asked for the file while it was edited, its original content stayed
  unavailable for good, even after you put it back.
- **`mirall share file download` asks whose file you mean.** When two
  members shared files of the same name, it took the first one without
  saying so. Name the member with `--from`.
- **An invite link that lets people in does so on a slow connection too.** When
  another member was slow to answer, someone joining through such a link could
  be shown for approval instead of being let in.
- **A declined join request is taken back even if the space's creator just went
  offline.** When another member declined it, the person asking could keep
  waiting until the creator was back. Both need this version.
- **Leaving a space ends your presence on its network at once.** Your
  computer stayed findable there until you restarted Mirall. No files or
  profile details were sent.
- **`mirall service off` removes the stored key in more cases.** With Mirall
  open and running its own sharing, the key stayed in your system's key
  store. The command also no longer mentions a key when the service was
  already off, or reports one removed when your Linux keyring didn't answer.
- **Connecting to an organization says it can receive your activity.** The
  dialog listed what the organization sees, but not that it can also have
  this computer's activity sent to it, now or later.
- **Resume Downloads works through paused files a few at a time.** It started
  every one at once, so on a slow connection nothing finished for a long
  while and some downloads stopped again. The rest now wait their turn, and
  a file you click still starts right away.
- **Large folders no longer stutter while you scroll or download.** With
  tens of thousands of files in a folder, scrolling was jerky and running
  downloads kept the processor busy for as long as the folder was open.
- **Mirroring a folder of many small files is no longer slow.** A mirror
  fetched them one after the other, which took minutes when the owner was
  far away. It now fetches several at once. Large files work as before.
- **The member list no longer takes half a minute to fill after you join a
  space.** That happened on a slow connection, in a space with 50 members
  who were offline.
- **Mirall no longer starts slowly when you mirror large folders.** Every
  start looked at each mirrored file before showing your spaces. With tens
  of thousands of files, or a slow or external drive, that was a noticeable
  wait.
- **An open space no longer keeps the processor busy while its files
  change.** The storage card read every folder in the space again after each
  change, for example while you added a folder or a mirror synced.
- **Exporting a long activity log no longer locks up the window.** With tens of
  thousands of entries, Mirall stopped responding for seconds, or longer on a
  slow computer, before the file was saved.
- **Mirall no longer stutters while a huge download is waiting.** With tens of
  thousands of files still to fetch, for example while their owner was offline,
  it froze for a moment every 15 seconds, longest on slower computers.
- **A failed change to the `mirall` command says so in plain words.** If you
  cancelled the password prompt on a Mac, the message was an internal name.

## v1.16.0

### 2026-12-23

Mirall comes in new themes: Solarized, Catppuccin, Gruvbox and High
contrast, each light and dark, and a Winter theme with falling snow. It can
also keep sharing after you close it, and a new `mirall` command opens it to
scripts and AI agents.

### Added

- **Themes.** Settings → Appearance now offers a choice of themes — Mirall,
  Solarized, Catppuccin, Gruvbox and High contrast — each in a light and a
  dark version. Every one meets the same contrast bar as Mirall.
- **Winter, until 3 January.** A seasonal theme in which it snows in the
  window and the snow settles on the controls. It lies still when your
  system asks for less motion. After 3 January Rosé Pine takes its place.
- **Keep sharing when Mirall is closed.** A new switch in Settings → General
  starts Mirall's sharing when you log in and keeps it running after you
  quit, so your files stay reachable without the window. It is off by
  default.
- **A `mirall` command for terminals, scripts and AI agents.** Automate
  spaces, sharing, transfers, backups and settings on your computer. With
  `--json` every command returns structured output, and exit codes tell a
  script or agent what happened. Install it in Settings → Advanced.
- **Mirall stops changes when your identity runs on two computers at once.**
  Both would sign their own history and break your spaces for everyone you
  share with, so each says so and waits until you choose the computer to
  keep. A restore now asks you to confirm the old computer is gone.
- **Locate file… for a shared file whose folder is gone.** Like a missing
  folder, the file is marked missing on disk, and Locate file… points it at
  where it is now. Members see it as not available until it's back.
- **Stop Sharing and Quit.** When Mirall keeps sharing after you quit, the
  tray and the Mirall menu offer a command that also stops sharing, until
  you next open Mirall.
- **Quit to Update on Windows.** When an update is ready, About now offers
  a button that quits Mirall so Windows can install it. Open Mirall again
  and you are on the new version.
- **Many more tips, starting with how Mirall differs from cloud storage.**
  The tips on the Spaces screen now also say that your files are only
  reachable while Mirall runs, that unsharing deletes nothing and that edits
  in a mirror are kept, and point out invites, filters, alerts and more.
- **Saved diagnostics also cover sharing without the window.** A problem can
  be traced even when it happened while Mirall's window was closed.

### Changed

- **Mirall now needs macOS 13 Ventura or later.** Apple has not updated
  macOS 12 Monterey since 2024. On a Mac that stays on Monterey, keep Mirall
  1.15 and set Install updates to Notify me: this version does not open
  there.
- **Mirall keeps its keys inside its storage folder.** Your identity, your
  folder keys, your organization's settings, the key that unlocks your
  identity and your private relay's key move there on the first start, so
  one folder holds everything. A version before 1.16 can no longer open it.
- **A "Mirall identity key" item in your system's key store, once Mirall
  starts at login.** Keychain, Credential Manager or your Linux keyring then
  also holds the key that unlocks your identity, so sharing can start
  without the window. Without the login service nothing is stored there.
- **The profile says what is wrong with the connection.** When the ring
  around your picture pulses, the Connection row now wears the same ring and
  names the problem, such as "Limited connection", instead of a small dot.
- **Mirror to Disk says that your edits are kept.** Its warning now explains
  that a file you change in a mirror is kept beside the owner's version as a
  conflicted copy, rather than only that it is reverted.
- **More screens link to help.** Messages that keep Mirall from opening, such
  as "Mirall is already running", the notice that your identity runs on
  another computer, and empty pages such as Transfers or a shared folder now
  link to the pages that explain them.
- **Your system's process list shows Mirall by name.** What used to appear
  as `bare` is now "Mirall Back End" in Activity Monitor on macOS and
  `mirall-backend` on Linux.

### Fixed

- **Cancelling a download no longer deletes a file you put there yourself.**
  A file of the same name, copied into the download folder while Mirall was
  still downloading it, was removed with the download.
- **A waiting transfer no longer replaces a file you saved meanwhile.** With
  many in line, a file you saved or edited under the name one of them was
  about to use was lost when its turn came.
- **On Linux, Mirall from the .deb no longer replaces another program.**
  Opened from a program that is an AppImage, such as a terminal, it could
  install its own update over that program's file, and start that program at
  login.
- **Restoring a backup no longer withdraws files you have not copied back
  yet.** They were unshared for everyone, and mirrors deleted their copies.
  They now stay, marked missing on disk, until you copy them back or stop
  sharing them.
- **Files and folders shared from a drive no longer vanish when it is not
  connected.** Mirall could take the empty place it leaves for a deletion
  and unshare everything on it. They now stay and return when the drive
  does. A deleted file disappears at once.
- **Files in a folder Mirall may not open stay shared.** When your system
  took away its permission to read a folder, Mirall took the files in it
  for deleted and withdrew them from everyone.
- **Being removed from a space no longer cuts a restore short.** Mirall then
  took your restored profile for confirmed, though nobody had checked it,
  and others could have refused it for good. It now waits.
- **Starting fresh on a locked computer keeps your private relay.** When
  Mirall could not open your data and you chose to start fresh, a computer
  set up with Mirall 1.15 forgot its private relay, and you had to set it up
  again.
- **Mirall stays responsive with tens of thousands of files waiting.** The
  Transfers page listed every one and froze the window. It now lists the
  first 50 in each state and says how many more there are.
- **Downloading a folder no longer leaves files out unnoticed.** When its
  file list could not be read to the end, Mirall downloaded the part it had
  and counted it as everything. It now says so and lets you try again.
- **On Windows and Linux, a second update in one session installs too.**
  When a newer version arrived before Mirall was restarted, it showed as
  ready but was never installed, and was downloaded again on the next start.
- **Someone removed while Mirall was closed is told when they return.** If
  another person had joined since, or the owner who removed them was gone
  too, the space stayed in their list with everyone offline.
- **Files ticked under one filter stay ticked under the next.** In a shared
  folder, selecting everything under a second filter, or clearing it, also
  dropped what was ticked before, so fewer files were downloaded.
- **Pause Downloads pauses the whole download.** On a large selection it
  missed the files that had not begun yet, and they went on downloading.
- **Mirall opens its window again after installing an update.** When it
  had been started in the background at login, it came back hidden after
  the restart.
- **A request to join that you approved stays approved.** Right after you
  approved it, the request could come back and ask you again.
- **Members are not asked about someone a join link may let in.** When
  Mirall could not yet check the link, every member was asked to review
  the request. It now first waits for the members who are connected.
- **Cancel All answers at once, however many files wait.** Cancelling a
  folder with tens of thousands of files took minutes, and until it was done
  the Transfers page listed the rest as paused.
- **Changing only upper and lower case in a name works in shared folders.**
  On macOS and Windows a mirror deleted the file and downloaded it again,
  and a folder renamed this way showed every file in it twice.
- **A download ends when its owner stops sharing the folder.** It stayed on
  the Transfers page with nothing left to fetch. Files that had already
  arrived are kept; one that was only partly here is discarded.
- **Shift-clicking no longer ticks files you did not mean.** When the file
  you started from was gone or filtered out, the range began at a wrong row.
- **An open subfolder shows files that come back to it.** Once it had been
  emptied, it stayed blank until you closed and reopened the shared folder.
- **A folder's download shows its real progress after the window was
  reopened.** It stayed at 0% and counted no finished file until the
  download ended.
- **A new member is no longer told about people removed before they
  joined.** Joining a space brought a notice and an Activity Log entry for
  every removal in its past, mostly of people the new member had never seen.

### Security

- **A removed member stays removed after the person who removed them
  leaves.** In a space whose owner had left, they were back for everyone
  once that person left too, and received its files again.
- **"Approve selected" no longer lets in someone you just denied.** A person
  whose request you had ticked before denying it was approved with the rest.
- **A dialog closes when Mirall moves to another space.** Left open while a
  notification or an invite link opened a different space, it then acted
  there: a folder picked for one space was shared with the other.
- **An owner who leaves and comes back as a member no longer decides.** With
  a modified app they could still remove people and name owners, and
  everyone's Mirall accepted it.
- **Removing someone ends every connection they have.** With two open at
  once, the second stayed and could still receive the space's list of files.
- **An organization's relay no longer learns the key of your private
  relay.** It did when you had a private relay of your own and the
  organization set an open one. Mirall now uses a fresh key there, and
  reconnects by itself when the organization changes the relay.

## v1.15.0

### 2026-12-13

Spaces now have an owner who can remove other space members. A shared
folder holds up to 50,000 files and opens at once, and Mirall says what
a share leaves out. A space's file lists now go only to its members.

### Added

- **Owners can remove a member and make others owners.** Whoever creates a
  space owns it, and the member list shows each role. A removed member
  keeps the files already downloaded and gets nothing new from members
  on Mirall 1.15 or later.
- **A shared folder says what it leaves out.** Before you share a folder,
  the preview counts the links, special files and files it cannot read or
  name, and the Activity Log entry carries the same numbers. Links are
  never followed, so nothing outside the folder is shared.
- **You are told when a role in a space changes.** The person made an
  owner or a member again, and the space's other owners, get a notice
  naming who did it, also for a change made while Mirall was closed. It
  is in the Activity Log too.
- **See how long a transfer took and how fast it went.** Activity Log rows
  show the duration and average speed of each download and upload, and
  Transfer Details adds the fastest stretch, pauses and a speed chart. The
  sender sees how long each person's copy took to arrive.
- **Check that a file is identical to one that was sent or received.**
  Activity Log settings → Check a File compares a file on your computer
  with your transfers, even after it left the space, and shows a SHA-256
  fingerprint the other person can compare with their copy.
- **Mirall points out features you have not used yet.** Now and then a
  short tip on the Spaces screen names one, such as favorites or
  mirroring a folder, when the way you use Mirall suggests it would help.
  At most one a week; switch them off in Settings → General.
- **An organization can have its managed computers send their activity to
  it.** Mirall shows when this is on and to whom, in Activity Log settings
  and on the Organization page. Only what happened and when is sent; the
  names of people, files and spaces stay on the computer.

### Changed

- **Administrators can open the Mirall Console from a managed computer.**
  The Organization page has a link to it, and so do the command palette
  and a new Organization item in the menu, next to Preferences. It appears
  once the organization's configuration names its Console.
- **A shared folder can hold up to 50,000 files, ten times as many as
  before.** Image sequences, plates and code repositories now fit in one
  folder. A larger one is still refused when you add it, and Mirall says
  how many files it has and what the limit is.
- **A shared folder that grows past the limit keeps working.** The files
  it already shares stay shared and up to date; new files wait, and the
  folder screen says how many. They are shared once the folder is back
  under the limit.
- **A folder opens at once, however many files it holds.** The folder
  screen reads and shows only the files in view. Filtering, Expand all and
  selecting work as before, and ticking a folder takes everything in it.
- **"On your device" counts what Mirall downloaded, not what is on the
  disk.** After you delete downloaded files outside Mirall, a folder still
  counts them until you scroll past them. Downloading the folder again
  fetches every file that is missing.
- **Transfers lists the folders you mirror.** A mirrored folder with files
  still to fetch is a row in its space, with its progress and Pause, Resume
  or Try again. The page no longer says that nothing is moving while a
  folder syncs, and Pause Downloads and Resume Downloads reach folders too.
- **Member lists show who is online first, owners ahead of members.** The
  faces on a space card follow the same order, so they match the list in
  the space; you no longer always come first.
- **Mirall stays responsive while it goes through a very large shared
  folder.** Counting, checking and sharing tens of thousands of files no
  longer holds up everything else Mirall does until the pass is done.
- **Windows lists Zsapping Software as Mirall's publisher.** It shows when
  you install, in Settings → Apps and in Mirall's file properties.
- **The Activity Log shows people's pictures.** Your own rows show your
  profile picture, and a member's rows show theirs while they are still in
  the space; everyone else keeps their initials.

### Fixed

- **Downloading many small files at once is no longer slow.** After the
  first 32 files, a download of a selection or a whole folder took about
  a second per file, however small the files were.
- **Mirall finds a new version when it checks for updates.** A check made
  just as Mirall connected could miss the new version and say Mirall was up
  to date, so the update could arrive much later or only after a restart.
- **Cancel All stops the whole download.** On a large selection it stopped
  only the files that had already begun, and the rest went on downloading.
  A screen reader now hears that the download was cancelled, not finished.
- **A mirrored folder counts the files in its own folder.** Files you had
  downloaded elsewhere were counted as mirrored, so the folder showed too
  few files to fetch and stood still while it copied them in.
- **A file that could not be added no longer stays listed as being added.**
  When reading it stopped, for example on a network drive that went away,
  the error was shown but the row stayed until Mirall was restarted.
- **A paused mirrored folder shows the files it already holds.** While it
  was paused, the folder said that none of its files were on this device.
- **Download progress covers the whole selection from the start.** While
  a large download was still starting, the files counted, the bytes left
  and the percentage followed only the files begun so far.
- **Progress keeps up while many files arrive.** The progress of a large
  download or a mirrored folder could stand still for long stretches and
  end well after the last file.
- **Close closes Add Folder and Mirror Folder from the preview.** The X and
  Escape went back one step there instead; Cancel still does.

### Security

- **A space's file lists are given only to its members.** Someone connected
  to you through one space no longer receives the file lists of your other
  spaces, and a removed member stops receiving the space's file lists at
  once, even while another space keeps the connection open.
- **A member can no longer put someone else out of a space.** Mirall took a
  space off when any member said its user had been removed. It now does so
  only when the owners' own records show the removal.

## v1.14.1

### 2026-12-03

Several large files added at once are all shared again, and a member who
rejoins a space stays in it once you approve them.

#### Fixed

- **Several large files added at once are all shared.** Files waiting their
  turn behind a slow one, such as a big video on a network share, could
  silently disappear. If Mirall does have to stop adding a file, it now says
  so and records it in the Activity Log.
- **A member who left a space and joins again is taken back when you approve
  them.** While Mirall had stayed open since they left, your approval could
  be undone a moment later: they saw the space as joined, but your member
  list never showed them.
- **On Windows, your Mirall data folder is limited to your account however
  Mirall is started.** Started from a Unix-style shell such as Git Bash,
  Mirall left the folder open to whoever its parent folder allows.
- **Back up now runs on the folder you just chose.** Asked for right after a
  change of backup folder, it could answer for the backup still finishing in
  the old folder and leave the new one waiting.
- **A download from a shared folder carries on when its owner moves that
  folder.** After the owner pointed Mirall at the folder's new place, a
  download in progress could stop as "File no longer shared by owner" and
  had to be started again, although the file had not changed.
- **An update that is ready stays ready.** A later check for updates, your
  own or one Mirall runs in the background, showed it as downloading again
  while its files were copied a second time.

## v1.14.0

### 2026-11-24

A Transfers page shows everything moving across your spaces, and you now
decide when Mirall updates. Large files are ready to share in about a third
of the time, and large transfers are faster and steadier. Also two security
fixes that keep people who only know a space's address out of it.

#### Added

- **A Transfers page shows everything moving across all your spaces.** Open
  it from the new header control, which shows the current speed while files
  transfer. Pause or resume all downloads, watch the speed over time and
  change the transfer limits without a trip through Settings.
- **You decide when Mirall updates.** Settings → General now has two
  choices: update automatically, as before, or notify me, which shows a new
  version and downloads nothing until you choose Update.
- **More of Mirall is in the command palette.** Check for updates, restart
  to update, back up now, show connection history and export the Activity
  Log from ⌘K, and find a screen by what it holds: "dark mode" finds
  Appearance.

#### Changed

- **Large files are ready to share in about a third of the time.**
  Mirall now uses more than one processor core to prepare a file of 8 MB or
  more, so the wait before a big share becomes available is much shorter.
- **Large transfers are faster and steadier.** Mirall now keeps more data
  in flight on fast connections. On a fast Wi-Fi network downloads ran about
  a third faster in our tests, and the pauses of around ten seconds that
  could slow a long transfer no longer appeared.
- **Icons look more consistent.** All icons now share one line weight, and
  the header's three controls have the same size and style. The empty space
  screen no longer shows the drag-and-drop illustration.
- **A transfer limit now matches the speed Mirall shows.** "5 MB/s" used to
  allow about 5.2 MB/s as the app displays speed; limits now count the same
  way as every other size. A preset you had picked stays selected.
- **Connecting to an organization says what it will see.** Before you
  connect, Mirall lists what the organization sees, such as the computer's
  name and Mirall version, and what it never sees: your files, your spaces
  and who you share with.
- **Removing a relay you joined with an invite takes effect at once.**
  Mirall no longer asks you to reconnect first, as it already did for an
  open relay. Adding or replacing one still asks.
- **About shows how far an update download has come.** The Updates card now
  has a progress bar with a percentage, and says when the download is
  waiting for the update network instead of looking stuck.
- **Selecting files no longer ticks every file first.** The control beside
  the filter is now a Select files button that shows the checkboxes with
  nothing selected; the box at the top still selects all of them.
- **Setting up a backup no longer waits for the first backup.** The dialog
  closes once your passphrase is checked, and the first backup runs in the
  background while you keep working. Settings → Backup shows its progress.

#### Fixed

- **Shared folders no longer stay missing after you leave a space and join
  it again.** Other members' folders, and files they added afterwards, only
  came back once Mirall was restarted.
- **Connecting to another organization could switch back to the previous
  one after a restart.** A configuration check still running for the old
  organization could overwrite the new one.
- **A Leave that could not finish no longer goes quiet.** The computer stays
  managed and keeps reporting to its organization until Leave succeeds.
- **Leaving an organization during its first backup no longer keeps backing
  up to the organization's folder.** That folder could become your own
  backup folder.
- **An Activity Log your organization keeps can no longer be shortened.**
  A shorter retention deleted older entries, so those choices are now
  unavailable while the organization keeps the record.
- **Joining or leaving an organization in the middle of a settings refresh
  or a report no longer leaves Mirall in the wrong state.** An organization
  that keeps the Activity Log also holds that lock while a deletion runs.
- **Detailed logging for a diagnostics file stays on when you leave the
  Diagnostics screen.** It switched off at once, so a problem reproduced
  on another screen was never recorded. It now stays on until you save the
  file.
- **Network Diagnostics and Advanced Details open from the command
  palette.**
- **A mirrored file you edit while its owner is offline now shows "Edited
  locally" at once.** It kept its verified check until the folder view
  refreshed for another reason.
- **Sharing a folder with many files no longer makes transfers stutter once
  a minute.** Mirall's check that shared files are still on disk held up
  everything else for over a second each time, most of all on Windows.
- **A file shared in two spaces no longer shows its downloader in both.**
  The space the downloader is not in listed them as "Unknown Member".
- **The drop highlight lines up with the drop area again.** When you drag
  files over a space, the highlight started lower than the "Drop to Share"
  box it replaces, so the two jumped as one faded into the other.
- **The drop highlight no longer flashes a file icon and "0 files" as it
  fades.** Dragging a file or folder out of a space again showed that for a
  moment; it now keeps what you were dragging until it is gone.

#### Security

- **Someone who knows one space's address no longer receives details of
  your other spaces.** Mirall now answers only a device that proves it
  knows that space. Members on a Mirall older than 1.12 should update
  to keep spaces they share with updated members in step.
- **Someone who knows a space's address can no longer cancel or turn down
  another person's request to join it.** A cancel or deny that does not
  name its sender is now ignored. Members on a Mirall older than 1.12
  must update for their cancels and denies to count.

## v1.13.1

### 2026-11-10

Downloads no longer stall on some Wi-Fi networks, and the Mirall icon shows
in the title bar on KDE Plasma (Wayland).

#### Fixed

- **Downloads no longer stall on some Wi-Fi networks.** On a network that
  loses packets often, a download could pause for a second or more at a
  time and run well below the connection's speed.
- **The Mirall icon shows in the window's title bar on KDE Plasma (Wayland).**
  It showed a generic placeholder there.

## v1.13.0

### 2026-10-24

Organizations can now manage Mirall: with an activation link from its
administrator, an organization sets your relay, Activity Log recording and
backup folder. Also a download folder for each space, files you can select
and act on together, and invites that open in a browser.

#### Added

- **Connect Mirall to your organization.** With an activation link from its
administrator, an organization can set your relay, Activity Log recording
and a required backup folder. About Mirall → Organization lists what it
manages, and you can leave there.
- **Choose where downloads go.** Each space keeps its own download folder,
named next to the filter. Every Download button offers your recent folders
and the folder picker, and the folder you pick becomes the space's.
- **Select several files and act on them together.** In a folder you browse
and on a space's file list, tick files and download or unshare them at
once. A folder's files keep their folders under your download folder.
- **Filter a space's files.** The space screen gained the folder screen's
filter field, so a file can be found by name among folders and loose files.
- **⌘F (Ctrl+F) jumps to the filter** on a space or folder screen. The
command palette also opens Backup settings and, on a computer an
organization manages, the organization's page.
- **Invite with a web link.** The invite dialog can hand out a link that
opens in a browser. People who don't have Mirall yet are offered the
download first, then join the space; the Join dialog accepts the link
pasted from any site.

#### Changed

- **Spaces are listed by recent activity.** The space where something last
happened, by you or a member, comes first, and each card says when.
- **⌘1–9 open your favorites.** Each favorite keeps its number however busy
your spaces get; hover its card to see it. An empty Favorites tab explains
what favorites do and how to add one.
- **Settings → Storage sets the download folder for new spaces.** Spaces you
already have keep their own folder when you change it.
- **Folder paths can be pasted, typed and copied.** Every folder field takes
a path as well as Browse…, and checks it the same way.
- **A file downloaded from a shared folder keeps its subfolders**, as a
batch download does.
- **A downloaded file on a drive that isn't connected says so** instead of
reading Available, and can be downloaded again elsewhere.
- **The space file list says when it may be incomplete.** While the file
list of a member who is online cannot be read yet, the list says more
files may appear, instead of looking complete or empty.
- **Space files say when their owner is offline or still preparing them.**
- **A download waiting for its turn says Waiting.** Only a few downloads run
at once; the rest read Waiting instead of Downloading until a slot frees.
- **Spaces and folders use more of a wide window.** The content now grows
to 1536 pixels, and the window can't be made narrower than 1024, so a
folder or space always keeps its side panel beside the file list.

#### Fixed

- **Turning off a mirror no longer loses an edit you made in it.** If you
stopped the mirror while Mirall was setting a local edit aside, only the
conflict copy survived. The edit now stays in place.
- **Two Mirall installs can no longer use the same data at once.** Opening
a second build, such as a beta beside the regular one, used to work on the
same files as the first. It now says "Mirall is already running" and asks
you to quit the other copy.
- **Backup no longer warns that data went missing after you leave a
space.** Leaving a space or cancelling a join is never counted as a loss,
and Backup settings no longer shows the warning.
- **A full disk pauses a mirror instead of retrying forever.** A file that
could not be written into the mirror was tried again every few seconds
without pausing the mirror or telling you. It now pauses like any other
disk problem and resumes cleanly once there is space.
- **A disconnected backup folder no longer makes Backup flicker.** Mirall
retried it as fast as it could and the error came and went. It now waits
longer between tries and says once, in the backup status, that the folder
isn't connected.
- **One file another program holds no longer pauses the whole mirror.**
Mirall now retries that file while the rest of the folder still takes
writes, instead of pausing the mirror for a permission error.
- **A download no longer starts over when its owner is offline.** Clicking
a partly downloaded file while its owner was away reset it to nothing
instead of resuming where it stopped.
- **Pausing a mirror no longer cancels a download of the same file.** A
file you downloaded by hand was cancelled when a mirror that wanted the
same content paused.
- **The next download starts as soon as one finishes.** A large file stood
at 100% for a few seconds after its last byte arrived, and queued downloads
waited for it. Downloads from a busy sender also run faster.
- **A download checking its file says Verifying.** When a finished file
still needs checking, its row shows "Verifying" with progress instead of a
bar frozen at 100%.
- **Folder sizes and storage totals say when they may be too low.** When a
member's file list could not be read yet, the Mirror to Disk dialog, its
preview and the space storage card now say so instead of showing a partial
count as final, and Mirall retries the read on its own.
- **A folder whose file list arrived only partly now fills in on its
own.** It stayed incomplete until something else changed in the space.
- **Members who mirror a folder now count as having its files.** The list
of who has a shared file left out everyone who received it through a
mirror rather than a download.
- **Search the Activity Log by what happened.** Typing an event such as
"space created", "relay removed" or "downloaded" found nothing, in every
language. Search now matches the event, the words of its sentence and the
folder, path or relay name shown under an entry, not only names.
- **Find names with accents.** Searching the Activity Log or a folder's
file list for a name such as "März" missed files and folders named in
Finder, which stores accented letters differently. Both spellings now match.
- **Who has a file no longer lists waiting members as downloading.**
Members who wait for you to finish indexing, or who are offline, now show
under Waiting instead of Downloading.
- **Easier-to-read forms.** Placeholder text, switches that are off and
error messages in dark mode now stand out clearly, and the invite field
shown while restoring a backup is visible again.
- **You can see where keyboard focus is.** The outline around the control
you reach with Tab was faint almost everywhere; it is now clearly visible,
also on banner buttons and on a chosen option.
- **Progress strips stand out from the page.** The blue strip above a
folder that is syncing or adding files, and above a running batch
download, all but blended into the page; it now reads clearly in light and
dark mode.
- **Files you add no longer jump around the list.** A new file appears
right where it stays, instead of at the top until Mirall has listed it.
- **The Activity Log names your folders.** Moving a folder logged "You moved
the folder" with no name, and a renamed folder's entries showed its old
name. Entries now use the name you see, and searching for it finds them.
- **A folder's storage total no longer drops a file while it is verified.**
The bytes on device of a resumed mirror file read as zero during the check.

## v1.12.0

### 2026-10-12

Back up Mirall and restore your whole account on a new computer, see who
already has the files you share, and see what takes up Mirall's storage.
Plus a large set of security fixes that keep people outside a space away
from your data, your computer and your downloads.

#### Added

- **Back up Mirall.** Settings → Backup keeps an encrypted backup on another
drive, a network folder or a folder that syncs to the cloud, locked with a
passphrase only you know. It runs on its own.
- **Restore from a backup on a new computer.** Choose "Restore from a
backup" on the welcome screen. Mirall opens right away and holds changes
until someone you share with confirms nothing newer exists.
- **See who has the files you share.** Each shared file shows how many
members have it, and who has it, has an older version or doesn't yet.
- **Choose which desktop notifications you get.** New alerts for join
requests, newly shared files and a member receiving your file, with a burst
from one person combined into one.
- **About Mirall has its own page** under Profile, with the update status,
a check for updates, and links to the privacy policy, legal notice and
license.
- **See what takes up Mirall's storage.** Settings → Storage breaks it down
by space, file index, Activity Log, downloads, the installed version and app
updates, and "Free up" clears what can go.
- **The Activity Log shows your relay at work:** when a relayed member is
connected directly again, and every change to your relay settings.

#### Changed

- **Windows 10 version 1903 or later is now required.** On 1809, Windows
kept Mirall's data in a private copy Mirall couldn't read.
- **Long file and folder names keep their ending.** A name too long for
its row is shortened in the middle, so the part that tells similar files
apart stays visible instead of being cut just before the extension.

#### Fixed

- **A mirrored folder no longer deletes files it didn't put there.** When
the owner deleted a file, your mirror removed whatever sat at that path,
even your own file. A mirror folder you delete now stays deleted.
- **Mirall no longer stops when your computer's secure storage can't open
your identity.** You can restore from your backup, try again, or start
fresh; the old data is set aside, not deleted.
- **Mirall no longer mistakes ordinary folders for cloud-synced ones.** A
folder whose path merely contained a word like "sandbox", "Inbox" or
"Megan" was taken for a Box or Mega folder and couldn't be shared or
mirrored.
- **The window no longer goes blank on a list that only just needs
scrolling.**
- **A download that can't be written now says why** instead of retrying as
if the sender were offline.
- **A finished download no longer starts over** when the disk briefly
returns too little data while Mirall checks the file.
- **Sharing several files at once now lists all of them right away,** for
you and for everyone in the space. Files waiting their turn show as "Queued"
and are no longer lost if you quit before they start.
- **App Storage no longer grows every time Mirall starts.** An unused
internal log is removed once when you update.
- **Old app updates no longer pile up.** Mirall keeps only the current one.
- **Leftover records are cleared** when you leave a space or a share you
mirror is deleted, and downloads that failed for good over 30 days ago are
forgotten.
- **No more "request denied" notice for a space you didn't ask to join.**

#### Security

- **You can no longer mirror into a folder that starts programs or holds
keys,** such as a startup folder or `~/.ssh`, where the owner's files could
run when you log in or replace your keys.
- **A download no longer writes through a link** or over a file that
appears where it is being saved.
- **People outside a space can no longer read your profile or file
lists.** Mirall sends them only to admitted members.
- **On Windows, your Mirall data folder is readable only by you.**
- **People outside a space can no longer fill your disk, restart your
downloads or get around your download speed limit.**
- **A planted join request can no longer freeze a space's member list.**
- **A member can no longer exhaust Mirall's memory** while you download
from them.
- **A malformed message can no longer cut a device off.**

## v1.11.2

### 2026-09-28

Closes security gaps that let people outside a space interfere with it, and
finishes two one-time cleanups that stalled or never ran on older profiles:
the move to the encrypted shared-folder index, and freeing storage left
behind by earlier versions.

#### Fixed

- **The shared-folder index is now encrypted at rest on every profile.** On
profiles whose index had been compacted, the one-time move to the encrypted
index failed on every start and left the previous, unencrypted copy in place.
- **Mirall frees storage left behind by older versions.** Profiles that
mirrored a folder before 1.10 could hold hundreds of megabytes of identical
copies of the same folder record. The extra copies are removed once, the
next time Mirall starts. Your folders and settings are unaffected.

#### Security

- **Only verified members can affect a space's members and downloads.**
Someone outside a space who knew its network address could stall your
downloads or send messages that changed who appeared to be a member.
Mirall now takes these only from members it has verified.
- **You can see whether the person who invited you has been verified.**
While your invite is pending, they are marked "Unverified" until Mirall
confirms they belong to the space.
- **The installed app can no longer be started in a debugging mode or
with modified files.**

## v1.11.1

### 2026-09-24

Finishes the relay work from 1.11, makes the file list honest about files
you have edited, and fixes a broad batch of silent failures.

#### Fixed

- **Turning off "Prefer the relay for every connection" now takes effect
straight away.** Connections already going through the relay stayed on it
until you restarted Mirall. They now switch to a direct connection where one
works, after any transfer in progress finishes.
- **Replacing your relay moves existing connections to the new one.**
Connections made through the old relay kept using it, with no notice.
- **With your relay turned off, another member's relay is no longer shown as
yours.** Network Status and the Activity Log called it "your relay", and
every change to your relay settings reconnected it, only for it to come
straight back. Relay settings now name the members whose own relay still
connects you, since turning yours off does not end theirs.
- **Notices that wait for you no longer disappear when others arrive.** A
notice that stays until you act on it — someone asking to join your space,
a declined request, being offline, or a missing download folder — could be
pushed off the screen by a few newer notices in a row. It now stays until
you close it or it no longer applies.
- **Downloads into a folder Mirall can't write to no longer retry
endlessly.** A download into a read-only folder or drive used to fail again
every time the sharer reconnected. It now shows "Permission denied" until
you fix the folder; then it resumes on its own, or you can press Retry.
- **A download stopped by a full disk or a missing drive picks up again by
itself.** Freeing space, reconnecting the drive or choosing another download
folder for the space did nothing until you pressed Retry. The download now
resumes on its own while the sharer is online. A download that stopped on a
full disk before this update still needs one Retry.
- **A partly downloaded file keeps its Discard button when the sharer goes
offline.** If the sharer edited the file and went offline before Mirall had
re-checked it, the row read "Not available" with no actions, and the partial
download stayed on disk. It now reads "Owner offline" with Discard Partial,
like files in a folder.
- **Files two people share under the same name no longer borrow each
other's status.** Your paused download of one person's copy also showed on
the other person's copy, with its own Resume and Discard.
- **One damaged folder share no longer stops your other shares from being
served after a restart.** Everyone could still see the files, but their
downloads stalled.
- **A file you edit inside a mirrored folder is marked "Edited locally".**
An edit that didn't change the file's size still showed as synced, with a
"content hash matches" badge that nothing had actually checked. Edited
files now say so, and explain that the shared version will be restored and
your edit kept as a conflicted copy.
- **An edit inside a mirrored folder is undone promptly.** Mirall promises
to restore the owner's version, but it could take up to five minutes. It
now notices within seconds. A file you delete from a mirror comes back the
same way.
- **A mirror you pause stays paused.** Pausing one while it was still
scanning could leave it running but showing "Active", and it could start
itself again later. Moving a mirror's folder while it was working could
also leave stray duplicate copies behind.
- **A file deleted from a mirror while the owner was offline is restored**
when they come back, instead of staying missing.
- **A file you are still indexing no longer hides the people waiting for
it.** Mirall lists a large file or folder before it has finished indexing
it, and anyone who clicks it waits — but nothing on your side showed that,
in exactly the window where quitting strands them. The row now shows their
avatars and "N waiting" while it indexes.
- **A burst of download problems is now one notification, not one per
file.** A folder downloading into a full disk, a read-only folder or a
missing download folder raised a separate system notification for every
file in it, and completed or paused folder downloads did the same. Mirall
now sends a single notification that counts the files.
- **Denying someone who has already been approved says what happened.** The
button silently cleared the request, leaving you to believe you had removed
someone who still had access. It now tells you they have already been
approved.
- **Joining a space no longer stalls on members who are offline.** Each
unreachable member was checked in turn, adding several seconds each, so a
space with a few offline members could leave you waiting. They are now
checked at once.
- **The Activity Log stops losing entries.** Someone joining, "downloaded
from you", a withdrawn approval and a join request could all go missing if
Mirall couldn't write the entry on the first try. Entries are now retried,
and entries still being written when you quit are finished first.
- **Starting to use a relay from an invite no longer reloads the window.**
Pressing Reconnect now after adding or replacing a relay with an invite
reloaded the whole of Mirall's window. It now reconnects while you stay
where you are.
- **Failed actions now say so.** If saving your profile, deleting the
Activity Log or turning on detailed logging didn't work, Mirall could stay
stuck on "Saving…", close the dialog as if it had worked, or say logging was
on when it wasn't. Copy buttons could also say "Copied!" when nothing was
copied, and picking a picture Mirall couldn't read as your avatar did
nothing. Mirall now tells you what went wrong and lets you try again.
- **Settings no longer show a change that wasn't saved.** The theme,
language, zoom, tray, login, notification and Activity Log switches were
set without checking the result, so a refused save left the switch showing
the new value. They now revert and tell you.
- **Deleting a folder share that fails keeps the dialog open** instead of
closing as though the folder were gone.
- **Reconnecting too soon says so.** Pressing Reconnect within the
cool-down quietly did nothing, and made a pending relay change look
applied. It now explains, and keeps the change pending.
- **A transfer limit that can't take effect until restart says so**,
instead of showing the new limit while Mirall kept using the old one.

## v1.11.0

### 2026-09-18

A space that never syncs can now be carried by a relay and mirrors tell you
honestly when the owner is gone. Plus a large batch of fixes to overall reliability, 
sync safety, dialogs and the log.

#### Added

- **Connect through a relay when the network blocks a direct link.** Some
networks — office Wi-Fi, a hotel, a mobile carrier — keep two devices
from reaching each other, and a space simply never syncs. Settings now
takes one relay, added with a key or with an invite from whoever runs
it, and tested the moment you add it. Your files stay encrypted end to
end; the relay only forwards them. Anyone you share with who has no
relay of their own uses yours.
- **See who you are reaching through a relay.** Network Status gains a
Relay row and a section grouped by relay: the masked key, whether it is
yours or the one that person brought, and the people being carried
through it. The Activity Log records each of those connections as its
own entry.
- **A warning before mirroring a folder that will list short.** The
mirror preview now shows the file count and warns when the owner's
folder exceeds the share limit, while still letting you confirm.
- **A distinct "owner offline" status for mirrors.** A mirror that cannot
reach the owner's listing now shows an "owner offline" pill and a
"waiting for owner" label instead of pretending to be synced or
syncing.
- **Diagnostics and Advanced details are screens of their own.** Network
status ended in a disclosure that appended six sections and 23 rows
below the fold; both now sit in a Troubleshooting group and open
properly.
- **Network status and network settings link to each other**, the way the
Activity Log and its settings already did, so changing a limit or a
relay no longer means backing out through two screens to see what it
did.

#### Fixed

- **A local edit is never overwritten because of an unrelated manual
download.** A manual download of the same file could vouch for the
mirrored copy, so an edit matching it was replaced with no conflicted
copy.
- **A restored or same-size replaced file is re-verified.** Mirror
verification trusted file age, so any restore that preserved
timestamps passed as verified forever. Files are now fingerprinted.
- **A pre-mount preview no longer claims a clean destination** for a file
it is about to download beside your own.
- **Names with non-Latin characters are no longer dropped.** Files and
folders containing ł, Cyrillic, CJK or emoji could vanish from
listings and scans.
- **Files being prepared at the same time show as separate rows** instead
of collapsing into one row that claimed the others as co-sharers.
- **Mirrors stop spinning against an offline or failing owner.** No more
endless "Preparing…" badges; a full volume or a deleted mount root is
caught before fetching; a file whose holders keep failing its hash
gets a bounded retry budget; an offline mirror still adopts what is
already on disk instead of reporting "syncing" for the whole outage.
- **A folder whose source disappears and returns clears "source missing"
again.** It could stay latched until you pressed Resume.
- **Joining with a large avatar no longer stalls silently.** Avatars over
the frame budget are clamped before they ride in the join request.
- **A denied joiner who knocks again is denied again.** The deny could be
lost in a race and the owner's banner kept resurfacing.
- **Leaving a space forgets the peer's signer key.** A stale key could
seal membership grants the joiner could not open.
- **A readmitted member is announced under their real name** instead of
"Unknown".
- **Failed remove and leave dialogs recover.** A rejected removal left
the dialog stuck, and a failed leave navigated you away from a space
you were still in.
- **A failed space creation is reported** instead of silently resetting
the dialog.
- **Every modal shares one Enter/Escape contract.** Enter no longer
double-submits or silently cancels, and destructive confirms rest on
Cancel.
- **Field errors are tied to their fields** in Edit Space, Edit Folder
and the path picker, so screen readers can find the explanation.
- **Retried errors collapse into one banner** instead of stacking
identical toasts.
- **Zoom from the View menu is remembered**, and the Appearance zoom
tiles mark the nearest preset instead of none.

## v1.10.1

### 2026-09-05

Mostly about not losing your files: three ways Mirall could delete or
overwrite something you had are closed. Errors now explain themselves
properly, and a folder that gets stuck picks itself back up.

#### Fixed

- **Your edits inside a mirrored folder are kept.** Changing a file in a
folder you mirror used to overwrite your version without warning.
Mirall now saves it beside the owner's as a "conflicted copy".
- **A folder that seems to have lost its files no longer deletes yours.**
An incomplete file list from the owner could remove hundreds of files
from your disk. A single pass may now never delete more than half of
what you hold.
- **A file shared from a network drive notices your edits again.** Files
on a mounted network volume went on serving their old contents to
everyone, with no error and no sign anything was wrong.
- **Error messages say what went wrong, in your language.** Different
problems shared one misleading message, and some appeared in English
whichever language you use. Every error now has its own wording in all
five.
- **Two actions that failed silently.** Creating an invite could leave
the button stuck on "Creating…" or hand you no link and no reason, and
revealing a shared folder that has moved blamed a missing file
instead.
- **The Activity Log covers shared folders, and gets its details right.**
Downloads from a shared folder were missing from it entirely, the
"granted access" entry named nobody, and its file sizes read too low.
- **Mirall tells you when it can't read a folder on your disk.** A
permission problem, a full disk or a folder that has moved now shows
on the folder itself — for its owner and for everyone mirroring it —
and clears as soon as you fix the cause.
- **A folder download that stalls now says so.** The progress bar simply
stopped moving before, with no notification; only files shared on
their own ever raised one.
- **A space that freezes picks itself back up.** With members Mirall
couldn't reach, the member list, join requests and folder list could
all stop updating. It now notices and restarts just the part that
stopped.
- **Quitting mid-task no longer leaves a folder broken.** Closing Mirall
while a shared folder was being created left one others could see but
you couldn't remove; closing it while moving a mirrored folder made
every member download the whole thing again.
- **No screen invents a number it failed to read.** A failed read showed
"0 files", or the default speed limit, instead of saying it couldn't
load — and a speed limit that didn't save was never put back.
- **Three mirroring annoyances.** A file saved under a second name was
listed as missing, a change arriving during a folder's first scan was
ignored until the next check, and downloading a file already on its
way did nothing at all.
- **Lighter while running, cleaner on quit.** Mirrored folders no longer
start an unlimited number of downloads at once, spaces stop rebuilding
their member list on unrelated traffic, and background work now stops
when you do.
- **Easier to read, and to hear.** The path under a folder was too faint
to read in both themes, Storage settings showed "Calculating storage…"
where a path belongs, and a file's status is now announced together
with its name.

#### Security

- **Mirall's internal parts check what they send each other.** Messages
between the window, the background process and the app's core could be
corrupted without anything noticing, unknown commands were ignored
rather than refused, and an unused internal route could set a watcher
on any folder on your disk.

## v1.10.0

### 2026-09-02

Reliability and performance fixes across sharing, syncing and transfers,
plus a rebuilt folder screen — one screen now, for the folders you share
and the ones you mirror. Spaces made before v1.7.0 are no longer
supported — see Changed.

#### Added

- **One folder screen, whether you share the folder or mirror it.** The
two used to show different things in different places. They are now
the same screen — same tiles, same file list, same buttons where you
left them — and only what you are allowed to do changes with your
role.
- **See who has the folder, and how each of them is doing.** A People
tile names the owner and everyone mirroring the folder, with a ring
around each face for in sync, still syncing, or paused, and the same
thing spelled out in text beside it. Until now only a folder's owner
could see any of this; now everyone does.
- **The folder itself, at a glance.** Its size, how many files, how many
of them are on your device, and a badge for what it is doing right
now: up to date, adding, syncing, paused, missing, or browse-only.
- **Filter a long folder.** A box above the file list narrows it as you
type, says how many of the total matched, and clears in one click. It
stays put while the folder works, so what you typed is never pushed
off the screen.
- **One band tells you what the folder is doing.** Adding files,
syncing, paused, owner offline, source missing — it says which, counts
down what is left, and carries the one button that helps: Pause,
Resume or Locate.
- **Rename a folder you share.** Edit Folder, in the header menu, gives
it a new name for everyone who has it, while the folder on your own
disk keeps the name you gave it there.
- **Keep a mirrored folder somewhere else on your disk.** Edit Folder on
a folder you mirror moves it — onto another drive, say. Files already
at the new location are recognised and not downloaded a second time;
only what is missing is fetched.

#### Changed

- **Free up space is gone; Mirall keeps its own storage in order.** The
action had little left to reclaim, and it could remove a file list it
should have kept. What it did that still mattered happens on its own
now: a member who leaves takes their leftovers with them, and Mirall
tidies up as it starts. The Storage screen still shows what is using
space.
- **Spaces made before v1.7.0 are no longer supported.** Every space
Mirall creates or joins is encrypted now, and a space older than that
release cannot be upgraded to it. Such a space is marked unsupported
rather than left half-working: it stays visible, but you cannot share
into it or invite anyone to it.

#### Fixed

- **Some added files, renames and edits could go missing or double up.**
A file added during an index, one the watcher missed, a rename that
only changed case, and an edit that kept the file's size and date were
each dropped, duplicated, or held back until the next six-hourly pass.
- **A file you add while a big folder is indexing no longer waits for
it.** Each space hashes its own queue, smallest files first, so a file
you drop in starts at once even while an index is running.
- **A space or file list that came up empty now loads.** Members you
share many spaces with could be cut off after a reconnect, and a few
offline members could stop the file list loading at all. Lists no
longer flash "nothing shared yet" on the way in.
- **What a folder is still adding is reported properly, on both sides.**
Your own view could stay empty for minutes on a large file, and
members saw only the two or three files being hashed at that moment; a
folder now names all the files and bytes it still has to read, on both
screens. Indexing is no longer counted or labelled as a download, the
bar no longer sits at full as though the file had finished, and
removing a folder no longer reports its files as being added.
- **An action cut short leaves less behind, and a stall gets noticed.** A
cancelled or finished transfer could come back to life, a file could
sit on "Adding" for good, unsharing could leave the share offered,
transfers running at quit never reached the Activity Log, and the disk
space a space you had left went on using was never reclaimed. An error
behind the scenes could leave Mirall quietly stuck with everything
still on screen, and a folder you mirror could stop syncing until the
next restart. Both are now spotted and picked back up on their own.
- **Mirall asks less of your computer during transfers and in big
folders.** Sending a file and keeping a mirrored folder in sync did
work that grew with the folder, a reconnect started every waiting
download at once, a running transfer redrew the whole list every
second, opening a large folder read the same records thousands of
times, and a listing you had navigated away from still ran to the end.
All are bounded now, your own downloads go first, and a file row keeps
up with its own progress and errors.
- **A session left running for days no longer gets heavier.** What
Mirall held on to for the members it had met and the files it was
serving kept growing, so a long session ended up slower than a fresh
start.

## v1.9.0

### 2026-08-27

Beside several enhancements and fixes, this release brings Mirall's new brand: 
a refined logo and a redrawn app icon.

#### Added

- **Mirall now tells you when your network is the problem.** It used to
call a connection healthy on any network that let it out, so a machine
nobody could reach still looked fine. It now judges whether people can
actually reach you, says so when they can't, and offers a page with
what to try. Network status can also save a diagnostics file with
identifying details left out.
- **The Activity Log records connection problems.** A new Network filter
keeps when this device went offline, when Mirall couldn't reach anyone,
and when members dropped out or came back — so the log explains a quiet
stretch instead of falling silent through it.
- **The cards beside a space remember how you left them.** Fold Space
Storage away, or switch the member list between the avatar row and the
full list, and each space keeps its own arrangement until you quit
Mirall.
- **Every screen can be reached from the keyboard.** Profile and the
Activity Log have shortcuts of their own; Network status, the Settings
pages, What's new and Send feedback are in the command palette
(⌘K / Ctrl-K).
- **The empty screens explain how Mirall works.** The spaces list, an
empty space, and the wait for approval each carry a card that says what
happens next and links to the documentation.

#### Fixed

- **Downloads survive a peer's upload cap.** A transfer from a limited
peer could stop with the file shown as paused, and Resume moved it only
a little further. A capped peer now says it is still there, and
interrupted downloads retry on their own.
- **A download says when its folder is gone.** A deleted, renamed, or
ejected download folder produced a generic "Transfer failed", and a
deleted folder was quietly recreated mid-download. Mirall now names the
folder as the problem, offers to change it, and stops retrying.
- **Clearing the Activity Log frees its disk space.** Clearing emptied
the log from view but left every entry on disk, so the store came out
larger than before. It is now cleared properly and the space comes
back, with your retention setting kept.
- **Speed limits are shared out fairly.** With a bandwidth cap set, a
transfer that started while nothing else was running could take more
than its share and stall a transfer running alongside it. Both now draw
from the cap evenly.

## v1.8.0

### 2026-08-18

#### Added

- **A record of what happened in your spaces.** The new Activity Log
gathers who joined, left, or was approved, and what was shared and
downloaded — kept on your device only. Open it from your Profile
page, then search it or narrow it down by space, person, or date.
Settings → Activity Log turns recording off, sets how long events are
kept, or clears the log.
- **Limit how much bandwidth Mirall uses.** A new Network page in
Settings caps download and upload speed — pick a preset, type your
own figure, or leave it unlimited. A change takes effect straight
away, including on transfers already running. The cap covers file
transfers only, so your spaces and members keep syncing normally.
- **A download folder of its own for each space.** Each space can save
its downloads wherever suits it — set Download Folder in Edit Space.
Spaces you leave alone keep using the folder from Settings → Storage,
and "Use default folder" puts a space back on it. Files you already
downloaded aren't moved, and a folder you share or mirror can't be
used, since anything landing there would be published to your peers.

#### Changed

- **A tidier way around your profile and settings.** The Account page is
now Profile, and everything on it is grouped: "This device" for your
connection, identity protection, and the Activity Log, "App" for the
version you're running, What's New, keyboard shortcuts, documentation,
and feedback. About has moved here out of Settings, which now holds
your preferences only.

#### Fixed

- **A shared folder that comes back is no longer flagged as missing.**
If the folder you shared went away and returned quickly — an external
drive reconnecting, a network share remounting — the "source missing"
warning on the folder and on its card stayed up even though
everything was working again. The warning now clears as soon as the
folder is back.

## v1.7.1

### 2026-08-05

#### Fixed

- **A space keeps working when someone leaves.** When the person who
created a space left it, the space quietly froze for everyone else —
nobody new could join, join requests went unanswered, and the member
list stopped updating. When any other member left, the people they had
invited were dropped along with them. Now only the person who actually
left is removed, and everyone else keeps their place.
- **Invite links open instead of quitting the app on Windows and Linux.**
Clicking a `mirall://join` invite link shut Mirall down on the spot —
whether it was already running or started by the click — so the only
way in was to copy the code out of the link and paste it into the Join
dialog by hand. Invite links now open the Join dialog as intended, and
a link with a trailing slash works as well as a bare code.

## v1.7.0

### 2026-07-12

This release adds approval-based space membership and is a major security
hardening update — see **Security** below. Existing installs upgrade and
migrate on their own, without changing your identity or your spaces.

This release also changes how Mirall shares your files — they're now served
directly from the originals on your computer, with no second copy kept
inside the app.

#### Added

- **Share straight from your files — no second copy.** Mirall used to
import a private copy of everything you shared into its own storage. It
now serves your shared files and folders directly from the originals on
your computer, so sharing no longer doubles their disk usage, and edits
to a shared file are picked up in place.
- **Approve who joins your spaces.** Joining a space is now a request:
the person stays pending until an existing member approves them, and
only then do they gain access to the space's contents. You'll see a
"wants to join" banner and can approve or deny individually or in a
batch; the person waiting sees a clear "waiting for approval" view.
Prefer the old open behaviour? Flip on **auto-approve** when you create
the invite and anyone with the code is admitted automatically. Until
someone is a full member, member-only actions stay blocked for them.
- **See who's downloading from you.** When someone downloads a file
you've shared, its row now shows their avatar — expand it to see each
person individually, with live progress, transfer speed, and an
estimate of how long they have left. Works for both individual files
and shared folders.
- **Live speed and time-remaining on transfers.** Downloads now show
their average speed and a steady estimate of the time remaining that
settles down instead of jumping around. While you wait on a file, you
can watch the owner's live preparation progress instead of a blank
"Preparing…", and the owner sees an estimate while a file is being
indexed.
- **Pause, resume, and stop transfers.** Downloads — single files and
folders alike — can be paused and resumed, stopped outright, and pick
back up on their own when the owner comes back online. Each finished
file carries a "verified" badge confirming its contents match the
original exactly.
- **Browse a shared folder as a collapsible tree.** Subfolders in a 
Shared Folder are now rows you can open and close, and each one
tells you what's inside at a glance: how many files it holds, their
total size, how many are already on your device, and how many are
downloading right now. **Expand all** and **Collapse all** fold the
whole tree at once, and the folders you leave open stay open as you
move around the app.
- **See who's mirroring a folder you shared.** A folder you own now
shows the people keeping a live copy of it, each with their current
state — synced, syncing, or paused. A single person shows by name;
several stack into a row of avatars with a summary. The states stay
accurate even while those people are offline.
- **A bigger target for drag-and-drop sharing.** Dragging a file
anywhere over a space now expands the drop zone to fill the whole area,
so it's easier to aim and drop files in to share.
- **Quit from the menu on Windows and Linux.** The File menu now offers
"Quit Mirall" (Ctrl+Q), so you can fully quit the app instead of only
closing it to the tray.

#### Security

- **Your local app data is encrypted on your device.** Mirall's local
bookkeeping — your list of spaces, mirrored folders, downloads, and
similar details — is now encrypted at rest with a key tied to your
identity, so copying Mirall's data folder no longer exposes it. Existing
data is migrated automatically the first time you open this version.
- **Only approved members can read a space.** A space's contents are now
gated by a per-space key that's handed out only once an existing member
approves your request to join — so being able to reach a space is no
longer the same as being able to read what's shared in it.
- **Your identity is encrypted on your device.** Your signing key is now
wrapped using your operating system's secure keychain and the plaintext
is removed from storage, so copying Mirall's data folder no longer hands
someone your identity. The Account screen shows this protection status.
- **Tougher against abusive peers.** Connection rate limits, sensible
caps, and a firewall for misbehaving peers keep a flood of requests or
oversized data from exhausting memory or CPU. Oversized avatars and
over-long display names sent by a peer are now rejected, and your own
avatar uploads are kept within sane bounds.

#### Changed

- **Simpler folder sharing.** Sharing a folder no longer asks you to pick
a transfer mode. The previous "On demand" option, and the cache-size
setting it added to Storage settings, have been removed — serving files
in place from their originals covers the same need automatically, with
no separate cache to manage.
- **Clearer, more consistent status colors.** File status labels now
follow a fixed, meaningful palette: green when a file is on your device,
blue while it's transferring, yellow when something needs your
attention, and red for an error.
- **File sizes now match what your operating system shows.** Sizes were divided in binary (1024) steps
but labelled with decimal units, so a file Finder reports as 629.68 GB could read as "586.4 GB".
Sizes now use the same decimal units as macOS Finder and GNOME Files, and very large files no 
longer show "undefined".
- **Invites now come only from inside the space.** Creating a space no
longer hands you an invite code on the spot — it ends on a simple
confirmation. To invite someone, open the space and use its **Invite**
dialog: choose whether to auto-approve and how long the invite stays
valid (2 hours, 2 days, or 2 weeks), then create a single link to
share. Expired links are refused when someone tries to join.
- **A native Mac build for each processor.** Mirall now ships separate
downloads for Intel and Apple Silicon Macs, so each gets a build matched
to its processor instead of a single Apple-Silicon-only build.

#### Fixed

- **Shared files stay inside the shared folder.** Specially crafted file
paths from a peer can no longer reach outside the folder you chose —
neither to read or stream files from an owner's disk, nor to write or
delete files on a mirror.
- **Mirroring never overwrites your own files.** If a shared file has the
same name as one you already have, the mirrored copy now lands under a
non-colliding name, and a peer can only ever remove its own mirrored
copy — never your original. A mirror also can't be placed directly on a
top-level personal folder such as Home, Desktop, Documents, or
Downloads.
- **Member lists stay in sync for everyone.** We rebuilt how membership
is shared between peers, so people no longer go missing, show up as
"Unknown", or get stuck — and someone approved by one member now
appears for everyone, not just the person who approved them. Members
also show their real name and avatar even before a direct connection is
made.
- **Leaving a space sticks, even if you quit part-way.** Quitting while 
a space was still being left could bring it back on next launch; 
the leave now completes instead of reappearing.
- **Files and members catch up on slow or flaky connections without a 
restart.** On unreliable links a late-approved member might not see the
space creator, and newly shared files could stay invisible until you 
restarted. Mirall now keeps re-checking in the background until 
everyone's view matches.
- **Pasted invite links work in the Join dialog.** Copying the "app link"
form of an invite and pasting it into Join now works, not just the bare
code.
- **Mirroring pauses instead of erroring when a write fails** — for
example when your disk is full or the destination is read-only — and
resumes once there's room, rather than retrying the failing file
forever.
- **Fixed a crash when showing a notification on Windows** for certain
spaces, members, or transfers.
- **Long names no longer overflow confirmation dialogs.** A long file,
folder, or space name in a Remove, Leave, Delete, or Mirror dialog
spilled out of the panel and pushed the close button aside. Names are
now shortened in the middle, keeping the file extension readable.

## v1.6.1

### 2026-06-03

#### Added

- **Set how much space on-demand sharing keeps ready.** A new control in
Storage settings caps the cache that "on demand" folders use to keep
recently opened files instantly available — anywhere from 512 MB to
3 GB, with 1 GB as the default.

#### Changed

- **Sharing a large folder is now instant.** Previewing a folder before
you share it no longer reads through every file first, so a folder with
tens of gigabytes opens right away instead of stalling. The scan runs
in the background with live progress and a cancel button, and very
large folders show a summary instead of an endless file list.

#### Fixed

- **No more flickering scrollbar while a mirrored folder downloads.** A
folder syncing in the background could briefly show a stray scrollbar
over empty space that flickered as files arrived. The folder view now
stays put.
- **Smoother "on demand" sharing.** Serving a file on demand no longer
freezes while someone is mirroring a large folder from you — recently
served files are kept ready and disk is tidied up quietly in the
background instead of all at once.
- **Folders shared from Windows now sync reliably.** On some Windows
drives, a shared folder recorded its internal file paths in a malformed
form that broke revealing files on disk, on-demand serving, and mirror
file counts — and could expose the owner's local folder path to other
members. Paths are now stored correctly, and existing shares repair
themselves automatically the next time they sync.
- **Clearer wording in the Add Folder dialog.** When sharing your own
folder, the preview no longer shows a confusing "already at the
destination" count or a "file list hidden" note that didn't apply.

## v1.6.0

### 2026-05-31

#### Added

- **Share whole folders, not just individual files.** Pick a folder on
your computer to share into a space and Mirall keeps it in sync — add,
edit, or remove files and everyone in the space sees the change
automatically. Subfolders come along too, so you can share an entire
folder tree.
- **Browse and mirror folders others share.** Open a shared folder to
see what's inside without downloading everything, or mirror it to a
folder on your own computer to keep a live, always-up-to-date copy.
Pause, resume, or stop mirroring whenever you want.
- **Share a folder "on demand".** A toggle in the Add Folder dialog
offers a folder's files to the space but only sends each one when
someone actually downloads it — handy for large folders you don't want
to push up front.
- **The application menu is now on Windows and Linux,** not just macOS.
- **See and free up space per shared folder.** Storage settings now
shows how much each shared folder is using, and Mirall reclaims unused
space on its own when a space goes quiet.
- **Collapsible Storage and Members panels** in the space sidebar, so
you can fold away what you're not using.

#### Changed

- **A more consistent interface throughout.** Status labels and colors, avatars, 
buttons, corner radii, and spacing have been harmonized across every
screen, so the whole app looks and behaves the same way wherever you are.
- **Quicker ways to get around.** Go back the way you would in a browser
— your mouse's back button, a two-finger swipe on macOS, or
Cmd/Ctrl+Left — and jump back to your spaces anytime from the logo or
with Ctrl+H (Cmd+Shift+H on Mac).
- **Full keyboard and screen-reader support.** Every screen is now
navigable by keyboard and works with assistive technology, and Mirall
honors your system's reduced-motion preference.
- **A pending update now shows in the About screen,** and the update
banner no longer covers up content while you work.
- **Fewer prompts when installing on Windows.** The installer no longer
asks for "access your internet connection" and "home or work networks"
permissions that Mirall never actually needed.

#### Fixed

- **Downloads no longer overwrite your existing files.** Saving a file
whose name matched one already in your downloads folder used to
replace it silently; downloads now land at a safe, non-colliding name.
- **Space members no longer go missing.** Joining a space with several
people could occasionally drop someone from your member list until you
reconnected — everyone now shows up reliably.
- **Windows updates now install reliably,** resolving a failure that
could stop a detected update from applying.
- **Re-adding a file at the same path is handled correctly** instead of
looking like a stuck, half-finished download.
- **No more flicker** when you drag a file over the drop zone.
- **A cancelled download no longer leaves a row stuck as "paused".**
- **The "on your device" indicator stays accurate** after a file is
removed or re-shared.
- **The file list stays usable** when no peers are currently connected.

## v1.5.3

### 2026-05-20

#### Fixed

- **Windows updates now install.** New versions were detected and the
update banner appeared, but on Windows the update never actually
applied — restarting just showed the banner again. Updates now
install correctly on quit and restart.
- **The version number shows immediately in the About screen** instead
of briefly (or, on some machines, indefinitely) displaying a
placeholder while it loaded.

## v1.5.2

### 2026-05-20

#### Fixed

- **Scrollbars match the app again.** They had reverted to the pale
system default — a light bar on the dark interface. Scrollbars now
follow the theme and render correctly across all platforms.

## v1.5.1

### 2026-05-19

#### Fixed

- **Invite code shown after creating a space now matches the one in the
Invite dialog.** Right after you created a space, the code on the
confirmation screen was still the old hex-with-dashes format and
didn't carry the space name — pasting it into a friend's Mirall
showed "Shared Space" instead of the real name. Both places now use
the same envelope, so the name you picked travels with the invite.

## v1.5.0

### 2026-05-12

#### Added

- **Shareable invite links.** You can now send an invite as a clickable
link that opens Mirall straight to the Join dialog, or as the plain
code — pick the format in the Invite dialog. Invites also carry the
space name, so the person joining sees what they're joining instead
of a generic "Shared Space".
- **New Account page.** Click your avatar in the top-right to open a
dedicated page that gathers your profile and your network connection
in one place.
- **At-a-glance connection status.** Your avatar gains a soft pulsing
ring when something's wrong — red if you've lost internet, amber
while Mirall is trying to recover. No ring means you're connected
and ready.
- **A heads-up when your connection drops.** A toast notification
appears the moment Mirall notices a problem, with a "Show details"
link that takes you straight to the new Network page.
- **Network page with friendly diagnostics.** Useful when a friend
can't reach you or a transfer stalls. The page explains what Mirall
sees about your connection, points out things worth checking (router,
VPN, firewall) when something's off, and includes a "Reconnect"
button to nudge things along.

#### Changed

- **Settings is now just app settings.** Profile editing and network
status moved out of Settings into the new Account page (click your
avatar). Settings keeps Appearance, General, Notifications, Storage,
and About.

#### Fixed

- **No more empty files from dropped folders.** Dragging a folder into
a space used to silently create an empty file with the folder's name
— folder uploads aren't supported yet. Mirall now recognises the
folder and shows a clear message asking you to pick individual files
instead.

## v1.4.0

### 2026-05-09

#### Added

- **Mirall now lives in your menu bar (macOS) or system tray
(Windows / Linux).** Closing the window no longer shuts the app down —
peers stay connected, transfers keep going, and notifications still
arrive. Click the tray icon to bring the window back. The new
Settings → General page lets you opt out of background mode, or opt
in to "Launch at login" so Mirall starts quietly with your computer.
- **Keyboard shortcuts and a command palette.** Press ⌘K (Ctrl-K) for
a search-style command palette that jumps to any space or runs any
action. Press ⌘/ (Ctrl-/) for the full shortcut list. The most
useful ones: new space (⌘N), join space (⌘J), add files to the
current space (⌘U), open Settings (⌘,), confirm any dialog
(⌘Enter).

#### Changed

- **Settings reorganized.** Theme, display size, and language now live
together under a new Appearance page. Background-mode and Launch at
login are grouped under General. The main Settings screen is just
your profile plus a tidy list of sub-pages — same controls, less
noise.

#### Fixed

- **No more duplicate "online" notifications.** When a peer's connection
briefly dropped and came back — closing your laptop lid, a flaky
network, a Wi-Fi handoff — Mirall could fire a fresh "X is online"
toast every time, sometimes several in a row. 
Now this should not happen anymore
- **No more white flash when resizing the window.** Fast OS-driven
resizes used to briefly paint blank pixels along the edges. The
window background now tracks your chosen theme, so resizes stay
seamless in both light and dark mode.

## v1.3.1

### 2026-05-07

#### Fixed

- **More reliable first launch.** Sometimes the first time you opened
Mirall after installing or updating, the window could come up blank
or stuck on the loading screen, and your spaces wouldn't connect.
Mirall now starts up cleanly even while a newer version is being
fetched in the background.
- **Smoother updates on Windows and Linux.** When a new version is
ready, Mirall now installs it quietly in the background while you
keep working. The next time you quit and reopen, you're already on
the new version — no more update banner that sticks around after
restart.
- **A11y** The 'Downloading' status pill was really hard to read with
the light theme enabled. Now we meet again the WCAG contrast ration
requirements and it also looks good again.

## v1.3.0

### 2026-05-07

#### Added

- **Choose where downloads go.** Storage settings has a new "Download
folder" entry at the top. Pick any folder via the native folder picker
and every download from every space lands there from then on. Defaults
to your OS Downloads folder; the choice persists across restarts.
- **Clear peer cache (per space).** A new kebab menu on each row in
Storage settings → Active Spaces lets you drop locally-cached content
from peers in just that space, without leaving it. Your own published
files stay; you can re-download anything from peers any time they're
online.
- **Notifications when a peer removes a shared file.** If the owner
deletes a file from their drive while you're downloading it — or while
you're paused waiting for them to come back online — Mirall now tells
you what happened ("File no longer shared by owner") and frees the
partial. Previously the transfer would just hang or fail silently.

#### Changed

- **Honest per-space storage figures.** Storage settings now counts
files you've downloaded from peers against the space they belong to,
instead of lumping them into "Other". The `Cache:` line and `% of total` for each space reflect what that space is actually using on
disk.
- **Atomic downloads.** In-progress downloads write to a separate
`.partial` file and rename to the final name only on completion. An
interrupted transfer can't leave a half-written file in your Downloads
folder.

#### Fixed

- Transfer-failed notifications now show a translated reason instead of
leaking the raw `TRANSFER_*` error code into the toast.

## v1.2.0

### 2026-05-06

#### Added

- **"What's new" modal.** After an update, Mirall shows you what
changed since the version you were last running. The full history 
is also available any time from Settings → About → What's new.
- **Italian interface.** Added Italian translations alongside German,
English, French, and Spanish.
- **Zoom levels.** Pick between Compact, Cozy, Default, and Spacious
under Settings → Appearance, or step through any size with Cmd/Ctrl
+, −, and 0. Your choice persists across restarts.

#### Changed

- Refreshed the light and dark themes — warmer per-space colors, a more
consistent palette across settings, and better legibility for body and
accent text in dark mode.

#### Fixed

- Linux: the AppImage stays executable after an automatic update, so it
launches normally without a manual `chmod +x` first.

## v1.1.4

### 2026-05-05

#### Changed

- Updates no longer restart the app on their own. A staged update is applied
the next time you quit Mirall yourself, so restarts happen on your schedule.

## v1.1.3

### 2026-05-04

#### Fixed

- A flapping connection no longer fires a stream of online/offline toasts —
notifications are now deduplicated per peer.

## v1.1.2

### 2026-05-04

#### Fixed

- Leaving a space now propagates to the rest of the mesh, so other members
see the change without having to restart their app.

## v1.1.1

### 2026-05-03

#### Fixed

- Windows: Mirall relaunches automatically after an update. Previously you
had to reopen it from the Start menu after every update.
- macOS: fixed a blank screen that could appear after an update was applied.
- About screen: the build identifier next to the version no longer always
reads "(0.0)" — it reflects the live update channel.

## v1.1.0

### 2026-05-03

#### Added

- **Desktop notifications.** Mirall surfaces incoming files and space
activity through your operating system's notification center.
- **French and Spanish interface.** Added French and Spanish translations
alongside German and English.
- Styled scrollbars in the space and file lists, matching Mirall's visual
language instead of the platform default.
- Progress feedback while leaving a space — the action used to look
unresponsive while cleanup was in flight.

#### Changed

- Text selection is disabled app-wide so the UI feels native. Anywhere a
value used to be copyable by selecting it — invite codes, space IDs —
now has a dedicated copy button.

#### Fixed

- **Screen reader support.** Icon-only buttons and clickable rows now
expose proper accessible names; back buttons on inner screens are
labelled.
- Notifications without an explicit icon now show the Mirall icon instead
of a generic placeholder.

## v1.0.4

### 2026-05-02

#### Fixed

- Windows: removed the blue accent ring Windows draws around Mirall's
taskbar icon when the window is active.

## v1.0.3

### 2026-05-02

#### Fixed

- Windows: refreshed app icon (no more generic default icon); icon refresh
across all platforms.

## v1.0.2

### 2026-05-01

#### Fixed

- Linux: the AppImage now integrates correctly with your desktop on first
launch — entry in the app menu, icons in the system tray.

## v1.0.1

### 2026-04-30

#### Added

- **German interface.** Mirall ships with German translations alongside
English. Your OS locale is detected automatically on first run; you can
override it under Settings → General → Sprache.

#### Fixed

- The file list now refreshes when a peer who was sharing files
disconnects. Affected files transition to "Owner offline" instead of
staying "Available" with a download button that did nothing.
- Windows: the update banner now appears as expected when a new build is
available. It was silently dormant before.
- Storage settings: replaced the misleading per-space progress bars with
a clear Cache / Metadata / share-of-total breakdown, plus an "Other" row
that surfaces unreferenced cache. Per-space figures are flagged as
estimates. The space sidebar card is renamed from "Space Storage" to
"File Storage".

## v1.0.0

### 2026-04-29

Initial public release.

#### Added

- Peer-to-peer file sharing. Your files travel directly between you and
the people you share with — there's no central server in the middle.
- **Spaces.** Group your shared files into named collections, each with
its own membership and invite codes. Members see only what's shared
with them.
- **Built-in updates.** Mirall checks for new versions on its own and
applies them automatically — no manual download, no reinstall.
- Onboarding flow on first run for choosing a display name and avatar.
- Available for macOS, Windows, and Linux.

