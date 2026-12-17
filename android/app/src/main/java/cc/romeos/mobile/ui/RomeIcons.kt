package cc.romeos.mobile.ui

import androidx.annotation.DrawableRes
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.res.vectorResource
import cc.romeos.mobile.R

/**
 * The app's icons: Material Symbols Rounded, weight 400, 24 dp (Apache 2.0), as vector
 * drawables in `res/drawable/ic_*.xml`. Icons that point a way (back, reply, log out) mirror
 * in right-to-left languages.
 */
object RomeIcons {
    val Add @Composable get() = icon(R.drawable.ic_add)
    val Appearance @Composable get() = icon(R.drawable.ic_contrast)
    val Archive @Composable get() = icon(R.drawable.ic_archive)
    val ArrowBack @Composable get() = icon(R.drawable.ic_arrow_back)
    val ArrowDown @Composable get() = icon(R.drawable.ic_arrow_downward)
    val ArrowUp @Composable get() = icon(R.drawable.ic_arrow_upward)
    val AttachFile @Composable get() = icon(R.drawable.ic_attach_file)
    val Audio @Composable get() = icon(R.drawable.ic_music_note)
    val Cancel @Composable get() = icon(R.drawable.ic_cancel)
    val Check @Composable get() = icon(R.drawable.ic_check)
    val CheckCircle @Composable get() = icon(R.drawable.ic_check_circle)
    val CheckCircleOutline @Composable get() = icon(R.drawable.ic_check_circle_outline)
    val Checklist @Composable get() = icon(R.drawable.ic_checklist)
    val ChevronDown @Composable get() = icon(R.drawable.ic_keyboard_arrow_down)
    val ChevronRight @Composable get() = icon(R.drawable.ic_chevron_right)
    val ChevronUp @Composable get() = icon(R.drawable.ic_keyboard_arrow_up)
    val Circle @Composable get() = icon(R.drawable.ic_circle)
    val Close @Composable get() = icon(R.drawable.ic_close)
    val Cloud @Composable get() = icon(R.drawable.ic_cloud)
    val Code @Composable get() = icon(R.drawable.ic_code)
    val Computer @Composable get() = icon(R.drawable.ic_laptop_mac)
    val Connections @Composable get() = icon(R.drawable.ic_hub)
    val Copy @Composable get() = icon(R.drawable.ic_content_copy)
    val Delete @Composable get() = icon(R.drawable.ic_delete)
    val Document @Composable get() = icon(R.drawable.ic_description)
    val Error @Composable get() = icon(R.drawable.ic_error)
    val Feed @Composable get() = icon(R.drawable.ic_rss_feed)
    val Feedback @Composable get() = icon(R.drawable.ic_chat_bubble)
    val File @Composable get() = icon(R.drawable.ic_draft)
    val Folder @Composable get() = icon(R.drawable.ic_folder)
    val Home @Composable get() = icon(R.drawable.ic_home)
    val Info @Composable get() = icon(R.drawable.ic_info)
    val Language @Composable get() = icon(R.drawable.ic_language)
    val Link @Composable get() = icon(R.drawable.ic_link)
    val Lock @Composable get() = icon(R.drawable.ic_lock)
    val Logout @Composable get() = icon(R.drawable.ic_logout)
    val Menu @Composable get() = icon(R.drawable.ic_menu)
    val Messages @Composable get() = icon(R.drawable.ic_forum)
    val Mic @Composable get() = icon(R.drawable.ic_mic)
    val MoreVert @Composable get() = icon(R.drawable.ic_more_vert)
    val NewFolder @Composable get() = icon(R.drawable.ic_create_new_folder)
    val OpenOutside @Composable get() = icon(R.drawable.ic_arrow_outward)
    val Page @Composable get() = icon(R.drawable.ic_web)
    val Paid @Composable get() = icon(R.drawable.ic_paid)
    val PersonRemove @Composable get() = icon(R.drawable.ic_person_remove)
    val Photo @Composable get() = icon(R.drawable.ic_image)
    val Pin @Composable get() = icon(R.drawable.ic_keep)
    val PinFilled @Composable get() = icon(R.drawable.ic_keep_fill)
    val PinOff @Composable get() = icon(R.drawable.ic_keep_off)
    val Refresh @Composable get() = icon(R.drawable.ic_refresh)
    val RemoveCircle @Composable get() = icon(R.drawable.ic_do_not_disturb_on)
    val Repeat @Composable get() = icon(R.drawable.ic_repeat)
    val Reply @Composable get() = icon(R.drawable.ic_reply)
    val Schedule @Composable get() = icon(R.drawable.ic_schedule)
    val Search @Composable get() = icon(R.drawable.ic_search)
    val SelectText @Composable get() = icon(R.drawable.ic_text_select_start)
    val Server @Composable get() = icon(R.drawable.ic_dns)
    val Settings @Composable get() = icon(R.drawable.ic_settings)
    val Share @Composable get() = icon(R.drawable.ic_share)
    val Shield @Composable get() = icon(R.drawable.ic_verified_user)
    val Sparkles @Composable get() = icon(R.drawable.ic_auto_awesome)
    val StopCircle @Composable get() = icon(R.drawable.ic_stop_circle)
    val Table @Composable get() = icon(R.drawable.ic_table)
    val Tag @Composable get() = icon(R.drawable.ic_tag)
    val Team @Composable get() = icon(R.drawable.ic_group)
    val Unarchive @Composable get() = icon(R.drawable.ic_unarchive)
    val Video @Composable get() = icon(R.drawable.ic_movie)
    val Voice @Composable get() = icon(R.drawable.ic_graphic_eq)
    val Warning @Composable get() = icon(R.drawable.ic_warning)

    @Composable
    private fun icon(@DrawableRes id: Int): ImageVector = ImageVector.vectorResource(id)
}
