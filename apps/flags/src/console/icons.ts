import * as Lucide from "lucide"
import type { UI } from "./view"

function icon(nodes: Lucide.IconNode) {
  return <M>(h: UI<M>, { className, size = 24 }: { className?: string; size?: number } = {}) =>
    h.svg
      .class(className)
      .attrs({
        width: String(size),
        height: String(size),
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        "stroke-width": "2",
        "stroke-linecap": "round",
        "stroke-linejoin": "round",
        "aria-hidden": "true",
      })
      .children(
        nodes.map(([shape, props]) =>
          h
            .el(shape)
            .attrs(Object.fromEntries(Object.entries(props).map(([key, value]) => [key, String(value)]))),
        ),
      )
}
export const AlertCircle = /* @__PURE__ */ icon(Lucide.AlertCircle)
export const Archive = /* @__PURE__ */ icon(Lucide.Archive)
export const ArrowDown = /* @__PURE__ */ icon(Lucide.ArrowDown)
export const ArrowLeft = /* @__PURE__ */ icon(Lucide.ArrowLeft)
export const ArrowRight = /* @__PURE__ */ icon(Lucide.ArrowRight)
export const ArrowUp = /* @__PURE__ */ icon(Lucide.ArrowUp)
export const ArrowUpRight = /* @__PURE__ */ icon(Lucide.ArrowUpRight)
export const Bell = /* @__PURE__ */ icon(Lucide.Bell)
export const BookOpen = /* @__PURE__ */ icon(Lucide.BookOpen)
export const Braces = /* @__PURE__ */ icon(Lucide.Braces)
export const Calculator = /* @__PURE__ */ icon(Lucide.Calculator)
export const CalendarCheck = /* @__PURE__ */ icon(Lucide.CalendarCheck)
export const ChartNoAxesColumn = /* @__PURE__ */ icon(Lucide.ChartNoAxesColumn)
export const ChartNoAxesCombined = /* @__PURE__ */ icon(Lucide.ChartNoAxesCombined)
export const ChartSpline = /* @__PURE__ */ icon(Lucide.ChartSpline)
export const Check = /* @__PURE__ */ icon(Lucide.Check)
export const ChevronDown = /* @__PURE__ */ icon(Lucide.ChevronDown)
export const ChevronRight = /* @__PURE__ */ icon(Lucide.ChevronRight)
export const CirclePlus = /* @__PURE__ */ icon(Lucide.CirclePlus)
export const ClipboardList = /* @__PURE__ */ icon(Lucide.ClipboardList)
export const Columns3 = /* @__PURE__ */ icon(Lucide.Columns3)
export const Copy = /* @__PURE__ */ icon(Lucide.Copy)
export const Database = /* @__PURE__ */ icon(Lucide.Database)
export const DatabaseZap = /* @__PURE__ */ icon(Lucide.DatabaseZap)
export const Download = /* @__PURE__ */ icon(Lucide.Download)
export const Edit3 = /* @__PURE__ */ icon(Lucide.Edit3)
export const Eye = /* @__PURE__ */ icon(Lucide.Eye)
export const EyeOff = /* @__PURE__ */ icon(Lucide.EyeOff)
export const FileCode2 = /* @__PURE__ */ icon(Lucide.FileCode2)
export const Filter = /* @__PURE__ */ icon(Lucide.Filter)
export const Flag = /* @__PURE__ */ icon(Lucide.Flag)
export const FlaskConical = /* @__PURE__ */ icon(Lucide.FlaskConical)
export const Funnel = /* @__PURE__ */ icon(Lucide.Funnel)
export const GitCompareArrows = /* @__PURE__ */ icon(Lucide.GitCompareArrows)
export const Globe2 = /* @__PURE__ */ icon(Lucide.Globe2)
export const GripVertical = /* @__PURE__ */ icon(Lucide.GripVertical)
export const History = /* @__PURE__ */ icon(Lucide.History)
export const Image = /* @__PURE__ */ icon(Lucide.Image)
export const KeyRound = /* @__PURE__ */ icon(Lucide.KeyRound)
export const LayoutDashboard = /* @__PURE__ */ icon(Lucide.LayoutDashboard)
export const Link2 = /* @__PURE__ */ icon(Lucide.Link2)
export const ListFilter = /* @__PURE__ */ icon(Lucide.ListFilter)
export const ListPlus = /* @__PURE__ */ icon(Lucide.ListPlus)
export const LockKeyhole = /* @__PURE__ */ icon(Lucide.LockKeyhole)
export const LogOut = /* @__PURE__ */ icon(Lucide.LogOut)
export const Maximize = /* @__PURE__ */ icon(Lucide.Maximize)
export const Minimize = /* @__PURE__ */ icon(Lucide.Minimize)
export const PanelsTopLeft = /* @__PURE__ */ icon(Lucide.PanelsTopLeft)
export const Pencil = /* @__PURE__ */ icon(Lucide.Pencil)
export const Pin = /* @__PURE__ */ icon(Lucide.Pin)
export const PinOff = /* @__PURE__ */ icon(Lucide.PinOff)
export const Play = /* @__PURE__ */ icon(Lucide.Play)
export const Plug = /* @__PURE__ */ icon(Lucide.Plug)
export const Plus = /* @__PURE__ */ icon(Lucide.Plus)
export const RefreshCcw = /* @__PURE__ */ icon(Lucide.RefreshCcw)
export const RefreshCw = /* @__PURE__ */ icon(Lucide.RefreshCw)
export const Repeat2 = /* @__PURE__ */ icon(Lucide.Repeat2)
export const RotateCcw = /* @__PURE__ */ icon(Lucide.RotateCcw)
export const Route = /* @__PURE__ */ icon(Lucide.Route)
export const Scale = /* @__PURE__ */ icon(Lucide.Scale)
export const Search = /* @__PURE__ */ icon(Lucide.Search)
export const Share2 = /* @__PURE__ */ icon(Lucide.Share2)
export const Shield = /* @__PURE__ */ icon(Lucide.Shield)
export const ShieldCheck = /* @__PURE__ */ icon(Lucide.ShieldCheck)
export const Snowflake = /* @__PURE__ */ icon(Lucide.Snowflake)
export const Sparkles = /* @__PURE__ */ icon(Lucide.Sparkles)
export const SquareTerminal = /* @__PURE__ */ icon(Lucide.SquareTerminal)
export const TableProperties = /* @__PURE__ */ icon(Lucide.TableProperties)
export const Text = /* @__PURE__ */ icon(Lucide.Text)
export const Trash2 = /* @__PURE__ */ icon(Lucide.Trash2)
export const Upload = /* @__PURE__ */ icon(Lucide.Upload)
export const Users = /* @__PURE__ */ icon(Lucide.Users)
export const UsersRound = /* @__PURE__ */ icon(Lucide.UsersRound)
export const Workflow = /* @__PURE__ */ icon(Lucide.Workflow)
export const X = /* @__PURE__ */ icon(Lucide.X)
