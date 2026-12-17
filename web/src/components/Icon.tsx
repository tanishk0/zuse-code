import { ArrowClockwiseIcon as ArrowClockwise } from "@phosphor-icons/react/ArrowClockwise";
import { ArrowRightIcon as ArrowRight } from "@phosphor-icons/react/ArrowRight";
import { ArrowUpIcon as ArrowUp } from "@phosphor-icons/react/ArrowUp";
import { ArrowLeftIcon as ArrowLeft } from "@phosphor-icons/react/ArrowLeft";
import { CaretDownIcon as CaretDown } from "@phosphor-icons/react/CaretDown";
import { CaretRightIcon as CaretRight } from "@phosphor-icons/react/CaretRight";
import { CheckIcon as Check } from "@phosphor-icons/react/Check";
import { ClockCounterClockwiseIcon as ClockCounterClockwise } from "@phosphor-icons/react/ClockCounterClockwise";
import { CodeIcon as Code } from "@phosphor-icons/react/Code";
import { CopyIcon as Copy } from "@phosphor-icons/react/Copy";
import { DownloadSimpleIcon as DownloadSimple } from "@phosphor-icons/react/DownloadSimple";
import { DotsThreeIcon as DotsThree } from "@phosphor-icons/react/DotsThree";
import { GitDiffIcon as GitDiff } from "@phosphor-icons/react/GitDiff";
import { FolderIcon as Folder } from "@phosphor-icons/react/Folder";
import { FolderMinusIcon as FolderMinus } from "@phosphor-icons/react/FolderMinus";
import { GithubLogoIcon as GithubLogo } from "@phosphor-icons/react/GithubLogo";
import { GitBranchIcon as GitBranch } from "@phosphor-icons/react/GitBranch";
import { GitPullRequestIcon as GitPullRequest } from "@phosphor-icons/react/GitPullRequest";
import { ImageIcon as Image } from "@phosphor-icons/react/Image";
import { ListIcon as List } from "@phosphor-icons/react/List";
import { MagnifyingGlassIcon as MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { PencilSimpleIcon as PencilSimple } from "@phosphor-icons/react/PencilSimple";
import { PushPinIcon as PushPin } from "@phosphor-icons/react/PushPin";
import { PlusIcon as Plus } from "@phosphor-icons/react/Plus";
import { SidebarSimpleIcon as SidebarSimple } from "@phosphor-icons/react/SidebarSimple";
import { SignOutIcon as SignOut } from "@phosphor-icons/react/SignOut";
import { SlidersHorizontalIcon as SlidersHorizontal } from "@phosphor-icons/react/SlidersHorizontal";
import { SquareIcon as Square } from "@phosphor-icons/react/Square";
import { TrashIcon as Trash } from "@phosphor-icons/react/Trash";
import { UserIcon as User } from "@phosphor-icons/react/User";
import { XIcon as X } from "@phosphor-icons/react/X";
import { ChartDonutIcon as ChartDonut } from "@phosphor-icons/react/ChartDonut";
import { NotePencilIcon as NotePencil } from "@phosphor-icons/react/NotePencil";
import { LightningIcon as Lightning } from "@phosphor-icons/react/Lightning";
import { ArrowSquareOutIcon as ArrowSquareOut } from "@phosphor-icons/react/ArrowSquareOut";
import { WarningCircleIcon as WarningCircle } from "@phosphor-icons/react/WarningCircle";

const icons = {
  image: Image,
  plus: Plus,
  "arrow-right": ArrowRight,
  "chevron-down": CaretDown,
  folder: Folder,
  refresh: ArrowClockwise,
  arrow: ArrowUp,
  chevron: CaretRight,
  branch: GitBranch,
  panel: GitDiff,
  history: ClockCounterClockwise,
  pull: GitPullRequest,
  close: X,
  stop: Square,
  download: DownloadSimple,
  github: GithubLogo,
  menu: List,
  edit: PencilSimple,
  trash: Trash,
  search: MagnifyingGlass,
  more: DotsThree,
  pin: PushPin,
  settings: SlidersHorizontal,
  user: User,
  usage: ChartDonut,
  logout: SignOut,
  back: ArrowLeft,
  copy: Copy,
  code: Code,
  sidebar: SidebarSimple,
  chat: NotePencil,
  remove: FolderMinus,
  check: Check,
  auto: Lightning,
  external: ArrowSquareOut,
  warning: WarningCircle,
};

export type IconName = keyof typeof icons;
export function Icon({ name, size = 16 }: { name: IconName; size?: number }) {
  const Glyph = icons[name];
  return (
    <Glyph
      size={size}
      weight={name === "github" || name === "stop" ? "fill" : "regular"}
      aria-hidden="true"
    />
  );
}
