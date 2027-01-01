import type { KubaiIconComponent, KubaiIconProps } from 'kubai-icons-react/line'
import ArrowDownLine from 'kubai-icons-react/line/icons/arrow-down'
import ArrowLeftLine from 'kubai-icons-react/line/icons/arrow-left'
import ArrowRightLine from 'kubai-icons-react/line/icons/arrow-right'
import ArrowUpLine from 'kubai-icons-react/line/icons/arrow-up'
import ArrowUpRightLine from 'kubai-icons-react/line/icons/arrow-up-right'
import AtSignLine from 'kubai-icons-react/line/icons/at-sign'
import BellLine from 'kubai-icons-react/line/icons/bell'
import BookOpenLine from 'kubai-icons-react/line/icons/book-open'
import CalendarDaysLine from 'kubai-icons-react/line/icons/calendar-days'
import CalendarPlusLine from 'kubai-icons-react/line/icons/calendar-plus'
import CheckLine from 'kubai-icons-react/line/icons/check'
import CheckCheckLine from 'kubai-icons-react/line/icons/check-check'
import ChevronDownLine from 'kubai-icons-react/line/icons/chevron-down'
import ChevronRightLine from 'kubai-icons-react/line/icons/chevron-right'
import ClockLine from 'kubai-icons-react/line/icons/clock'
import CompassLine from 'kubai-icons-react/line/icons/compass'
import CopyLine from 'kubai-icons-react/line/icons/copy'
import DownloadLine from 'kubai-icons-react/line/icons/download'
import EyeLine from 'kubai-icons-react/line/icons/eye'
import EyeOffLine from 'kubai-icons-react/line/icons/eye-off'
import FileTextLine from 'kubai-icons-react/line/icons/file-text'
import GlobeLine from 'kubai-icons-react/line/icons/globe'
import HeartLine from 'kubai-icons-react/line/icons/heart'
import HeadphonesLine from 'kubai-icons-react/line/icons/headphones'
import LanguagesLine from 'kubai-icons-react/line/icons/languages'
import LayoutDashboardLine from 'kubai-icons-react/line/icons/layout-dashboard'
import ListChecksLine from 'kubai-icons-react/line/icons/list-checks'
import ListPlusLine from 'kubai-icons-react/line/icons/list-plus'
import LoaderCircleLine from 'kubai-icons-react/line/icons/loader-circle'
import LogOutLine from 'kubai-icons-react/line/icons/log-out'
import MapPinLine from 'kubai-icons-react/line/icons/map-pin'
import MenuLine from 'kubai-icons-react/line/icons/menu'
import MessageCircleLine from 'kubai-icons-react/line/icons/message-circle'
import MessagesSquareLine from 'kubai-icons-react/line/icons/messages-square'
import MinusLine from 'kubai-icons-react/line/icons/minus'
import MonitorLine from 'kubai-icons-react/line/icons/monitor'
import MoonLine from 'kubai-icons-react/line/icons/moon'
import NotebookLine from 'kubai-icons-react/line/icons/notebook'
import SidebarLine from 'kubai-icons-react/line/icons/sidebar'
import PaperclipLine from 'kubai-icons-react/line/icons/paperclip'
import PencilLineLine from 'kubai-icons-react/line/icons/pencil-line'
import PlusLine from 'kubai-icons-react/line/icons/plus'
import RotateCcwLine from 'kubai-icons-react/line/icons/rotate-ccw'
import RotateCwLine from 'kubai-icons-react/line/icons/rotate-cw'
import ReplyLine from 'kubai-icons-react/line/icons/reply'
import SearchLine from 'kubai-icons-react/line/icons/search'
import ServerLine from 'kubai-icons-react/line/icons/server'
import SlidersLine from 'kubai-icons-react/line/icons/sliders'
import SmartphoneLine from 'kubai-icons-react/line/icons/smartphone'
import SparklesLine from 'kubai-icons-react/line/icons/sparkles'
import SquareLine from 'kubai-icons-react/line/icons/square'
import SquarePenLine from 'kubai-icons-react/line/icons/square-pen'
import SunLine from 'kubai-icons-react/line/icons/sun'
import SunriseLine from 'kubai-icons-react/line/icons/sunrise'
import SunsetLine from 'kubai-icons-react/line/icons/sunset'
import UserRoundLine from 'kubai-icons-react/line/icons/user-round'
import UserRoundPlusLine from 'kubai-icons-react/line/icons/user-round-plus'
import UsersRoundLine from 'kubai-icons-react/line/icons/users-round'
import WorkflowLine from 'kubai-icons-react/line/icons/workflow'
import XLine from 'kubai-icons-react/line/icons/x'

function icon(Glyph: KubaiIconComponent) {
  return function Icon(props: KubaiIconProps) {
    return <Glyph size={20} strokeWidth={1.75} trigger="auto" {...props} />
  }
}

export const ArrowDown = icon(ArrowDownLine)
export const ArrowLeft = icon(ArrowLeftLine)
export const ArrowRight = icon(ArrowRightLine)
export const ArrowUp = icon(ArrowUpLine)
export const ArrowUpRight = icon(ArrowUpRightLine)
export const AtSign = icon(AtSignLine)
export const Bell = icon(BellLine)
export const BookOpen = icon(BookOpenLine)
export const CalendarDays = icon(CalendarDaysLine)
export const CalendarPlus = icon(CalendarPlusLine)
export const Check = icon(CheckLine)
export const CheckCheck = icon(CheckCheckLine)
export const ChevronDown = icon(ChevronDownLine)
export const ChevronRight = icon(ChevronRightLine)
export const Clock3 = icon(ClockLine)
export const Compass = icon(CompassLine)
export const Copy = icon(CopyLine)
export const Download = icon(DownloadLine)
export const Eye = icon(EyeLine)
export const EyeOff = icon(EyeOffLine)
export const FileText = icon(FileTextLine)
export const Globe = icon(GlobeLine)
export const HandHeart = icon(HeartLine)
export const Headphones = icon(HeadphonesLine)
export const Languages = icon(LanguagesLine)
export const LayoutDashboard = icon(LayoutDashboardLine)
export const ListChecks = icon(ListChecksLine)
export const ListPlus = icon(ListPlusLine)
export const LoaderCircle = icon(LoaderCircleLine)
export const LogOut = icon(LogOutLine)
export const MapPin = icon(MapPinLine)
export const Menu = icon(MenuLine)
export const MessageCircle = icon(MessageCircleLine)
export const MessagesSquare = icon(MessagesSquareLine)
export const Minus = icon(MinusLine)
export const Monitor = icon(MonitorLine)
export const Moon = icon(MoonLine)
export const Notebook = icon(NotebookLine)
export const PanelLeft = icon(SidebarLine)
export const Paperclip = icon(PaperclipLine)
export const PencilLine = icon(PencilLineLine)
export const Plus = icon(PlusLine)
export const RefreshCcw = icon(RotateCcwLine)
export const RefreshCw = icon(RotateCwLine)
export const Reply = icon(ReplyLine)
export const Search = icon(SearchLine)
export const Server = icon(ServerLine)
export const Settings2 = icon(SlidersLine)
export const Smartphone = icon(SmartphoneLine)
export const Sparkles = icon(SparklesLine)
export const Square = icon(SquareLine)
export const SquarePen = icon(SquarePenLine)
export const Sun = icon(SunLine)
export const Sunrise = icon(SunriseLine)
export const Sunset = icon(SunsetLine)
export const UserRound = icon(UserRoundLine)
export const UserRoundPlus = icon(UserRoundPlusLine)
export const UsersRound = icon(UsersRoundLine)
export const Workflow = icon(WorkflowLine)
export const X = icon(XLine)

export function Petals({ size = 20, strokeWidth = 1.6, ...props }: { size?: number; strokeWidth?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" {...props}>
      <path d="M10.5 13.5C8.2 12.8 7 10.9 7.6 8.9c.5-1.7 2.4-2.5 3.9-1.6 1.2.7 1.5 2.6-1 6.2Z" />
      <path d="M10.5 13.5c-2.3.7-4.3-.1-4.9-2M10.5 13.5c-1 2.2-3 3.4-4.8 2.6-1.5-.7-1.7-2.7-.3-3.8 1-.8 2.9-.7 5.1 1.2Z" />
      <path d="M10.5 13.5c2.3-.9 4.4-.3 5.1 1.5.6 1.6-.5 3.3-2.3 3.3-1.4 0-2.7-1.3-2.8-4.8Z" />
      <path d="M10.5 13.5c.2 2.5-1 4.3-3 4.6" />
      <path d="M14.5 9.5c.3-2.8 2.2-4.8 5-5.3-.2 2.9-2.1 4.9-5 5.3Z" />
    </svg>
  )
}
