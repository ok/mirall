import ApprovalModal from './ApprovalModal.js'
import InviteModal from './InviteModal.js'
import LeaveSpaceModal from './LeaveSpaceModal.js'
import EditSpaceModal from './EditSpaceModal.js'
import RemoveFileModal from './RemoveFileModal.js'
import UnshareFilesModal from './UnshareFilesModal.js'
import AddFolderShareModal from './AddFolderShareModal.js'
import DeleteFolderShareModal from './DeleteFolderShareModal.js'
import MirrorFolderModal from './MirrorFolderModal.js'
import RemoveMemberModal from './RemoveMemberModal.js'
import StepDownModal from './StepDownModal.js'
import { request } from '../../ipc/ipc.js'
import type { FileEntry, JoinRequest, Space, SpaceMember } from '../../types/types.js'
import type { SpaceMemberRoles } from '../../../shared/contract/responses.js'
import type { ShareWithRole } from '../../hooks/useShares.js'

// The dialogs this screen can show, one at a time by construction. They were eight independent
// pieces of state and nothing held them apart: an action arriving from another screen could raise a
// second dialog behind the one already up. Each carries exactly what it needs to open.
export type SpaceDialog =
  | { kind: 'invite' }
  | { kind: 'approval' }
  | { kind: 'leave' }
  | { kind: 'edit' }
  | { kind: 'remove-file'; file: FileEntry }
  | { kind: 'unshare-files'; files: FileEntry[] }
  | { kind: 'add-folder'; path: string }
  | { kind: 'delete-share'; share: ShareWithRole }
  | { kind: 'mirror-share'; share: ShareWithRole }
  | { kind: 'remove-member'; member: SpaceMember }
  | { kind: 'step-down' }

const NO_FILES: FileEntry[] = []

interface FileDialogsProps {
  dialog: SpaceDialog | null
  spaceId: string
  onClose: () => void
  onUnshareFile: (path: string) => Promise<void>
  onUnsharedFiles: () => void
}

// The two dialogs about loose files: one file's removal, and a selection's.
function FileDialogs({ dialog, spaceId, onClose, onUnshareFile, onUnsharedFiles }: FileDialogsProps) {
  return (
    <>
      <RemoveFileModal
        isOpen={dialog?.kind === 'remove-file'}
        filePath={dialog?.kind === 'remove-file' ? dialog.file.path : ''}
        onClose={onClose}
        onRemove={async () => {
          if (dialog?.kind !== 'remove-file') return
          await onUnshareFile(dialog.file.path)
          onClose()
        }}
      />
      <UnshareFilesModal
        isOpen={dialog?.kind === 'unshare-files'}
        spaceId={spaceId}
        files={dialog?.kind === 'unshare-files' ? dialog.files : NO_FILES}
        onClose={onClose}
        onDone={() => { onClose(); onUnsharedFiles() }}
      />
    </>
  )
}

// The part of useMemberActions the dialogs act through.
interface MemberDialogActions {
  roles: SpaceMemberRoles
  onRemoveMember: (publicKey: string) => Promise<void>
  onStepDown: () => Promise<void>
}

interface MemberDialogsProps {
  dialog: SpaceDialog | null
  spaceName: string
  actions: MemberDialogActions
  onClose: () => void
}

// The two dialogs an owner's row menu opens: removing a member, and giving up the owner role.
function MemberDialogs({ dialog, spaceName, actions: { roles, onRemoveMember, onStepDown }, onClose }: MemberDialogsProps) {
  const target = dialog?.kind === 'remove-member' ? dialog.member : null
  const rows = roles?.members ?? []
  return (
    <>
      <RemoveMemberModal
        isOpen={!!target}
        memberName={target?.displayName ?? ''}
        spaceName={spaceName}
        memberCount={rows.length}
        notEnforcing={rows.filter((r) => !r.enforcesRemoval && r.publicKey !== target?.publicKey).length}
        onClose={onClose}
        onRemove={async () => { if (target) await onRemoveMember(target.publicKey) }}
      />
      <StepDownModal isOpen={dialog?.kind === 'step-down'} spaceName={spaceName} onClose={onClose} onStepDown={onStepDown} />
    </>
  )
}

// Every dialog the space screen can show, in one place: which one is on screen is the `dialog`
// union's job, and this reads it. It lives apart from the screen because the screen's own body is
// about the content behind them.
export default function SpaceDialogs({
  dialog, onClose, space, spaceId, spaceName, requests, busyKeys, members, existingShareNames,
  onApproveMany, onDeny, onCreateInvite, onSaveSpace, onLeave, onLeft, onUnshareFile, onUnsharedFiles,
  memberActions,
}: {
  memberActions: MemberDialogActions
  dialog: SpaceDialog | null
  onClose: () => void
  space: Space | undefined
  spaceId: string
  spaceName: string
  requests: JoinRequest[]
  busyKeys: Set<string>
  members: SpaceMember[]
  existingShareNames: string[]
  onApproveMany: (keys: string[]) => void
  onDeny: (publicKey: string) => void
  onCreateInvite: (opts: { autoApprove: boolean; expiresInMs: number }) => Promise<string>
  onSaveSpace: (spaceId: string, name: string, icon: string, downloadFolder?: string) => Promise<Space>
  onLeave: () => Promise<void>
  onLeft: () => void
  onUnshareFile: (path: string) => Promise<void>
  onUnsharedFiles: () => void
}) {
  return (
    <>
      {dialog?.kind === 'approval' && (
        <ApprovalModal
          isOpen
          requests={requests}
          busyKeys={busyKeys}
          onApproveMany={onApproveMany}
          onDeny={onDeny}
          onClose={onClose}
        />
      )}
      <InviteModal
        isOpen={dialog?.kind === 'invite'}
        onCreate={onCreateInvite}
        onClose={onClose}
      />
      <LeaveSpaceModal
        isOpen={dialog?.kind === 'leave'}
        spaceName={spaceName}
        onClose={onClose}
        onLeave={onLeave}
        onComplete={onLeft}
      />
      {space && dialog?.kind === 'edit' && (
        <EditSpaceModal
          space={space}
          onSave={onSaveSpace}
          onClose={onClose}
        />
      )}
      <MemberDialogs dialog={dialog} spaceName={spaceName} actions={memberActions} onClose={onClose} />
      <FileDialogs dialog={dialog} spaceId={spaceId} onClose={onClose} onUnshareFile={onUnshareFile} onUnsharedFiles={onUnsharedFiles} />
      <AddFolderShareModal
        isOpen={dialog?.kind === 'add-folder'}
        spaceId={spaceId}
        spaceName={spaceName}
        existingShareNames={existingShareNames}
        initialMountPath={dialog?.kind === 'add-folder' ? dialog.path : ''}
        onClose={onClose}
        onCreated={onClose}
      />
      <DeleteFolderShareModal
        isOpen={dialog?.kind === 'delete-share'}
        folderName={dialog?.kind === 'delete-share' ? dialog.share.name : ''}
        spaceName={spaceName}
        onClose={onClose}
        onDelete={async () => {
          if (dialog?.kind !== 'delete-share') return
          await request('owned-folder:delete', { spaceId, shareId: dialog.share.id })
          onClose()
        }}
      />
      {dialog?.kind === 'mirror-share' && (
        <MirrorFolderModal
          isOpen
          share={dialog.share}
          owner={members.find((m) => m.publicKey === dialog.share.owner) ?? null}
          onClose={onClose}
          onMounted={onClose}
        />
      )}
    </>
  )
}
