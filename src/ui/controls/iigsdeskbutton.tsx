import { FontAwesomeIcon } from "@fortawesome/react-fontawesome"
import { faDesktop } from "@fortawesome/free-solid-svg-icons"
import { useTranslation } from "../../i18n/useTranslation"
import { handleGetMachineName, passIigsDeskPanel } from "../main2worker"

// The Apple IIgs ROM keeps its Desk Accessories menu (Control Panel, Alternate
// Display Mode, Quit) behind the three-key chord Control + Open Apple + Escape.
// The ADB micro-controller answers that chord itself, so the guest never sees a
// key the UI could send: the worker has to inject the ADB events, and this
// button is the one-click way to ask for them. It is IIgs-only because no other
// machine has an ADB keyboard, a ROM desk manager, or the chord.
const IigsDeskButton = () => {
  const { t } = useTranslation()
  if (handleGetMachineName() !== "APPLE2GS") return null
  const label = t("machine.iigsDeskPanel")
  return <button className="push-button"
    id="tour-iigs-desk-button"
    type="button"
    title={label}
    aria-label={label}
    onClick={() => { passIigsDeskPanel() }}>
    <FontAwesomeIcon icon={faDesktop} />
  </button>
}

export default IigsDeskButton
