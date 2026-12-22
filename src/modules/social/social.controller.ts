import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post, Put, Query, Req, UseGuards, UseInterceptors } from '@nestjs/common';
import { PushFlushInterceptor } from '../notifications/push-flush.interceptor';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiTags } from '@nestjs/swagger';
import { BusinessScopeGuard } from '../../common/guards/business-scope.guard';
import { BusinessRole, Roles } from '../../common/decorators/roles.decorator';
import { AuthUser, CurrentUser } from '../../common/decorators/current-user.decorator';
import { BusinessId } from '../../common/decorators/business.decorator';
import { SocialService } from './social.service';
import { MetaConnectService } from './meta-connect.service';
import { QuickRepliesService } from './quick-replies.service';
import { InboxRulesService } from './inbox-rules.service';
import {
  ApproveDraftDto, AssignmentRuleDto, CreatePostDto, AttributionQueryDto, ChannelSettingsDto, EmbeddedSignupDto, ListConversationsDto, QuickReplyDto, SendMessageDto, SendTemplateDto, UpdateConversationDto, UpdatePostDto, ReactDto, AttachmentUploadDto, SendAttachmentDto, AvatarsDto,
} from './social.dto';

const ID = new ParseUUIDPipe();

/** Social inbox, Meta channels, publishing, ads and usage. Read: team; reply: owner/admin/sales; setup: owner/admin. */
@ApiTags('social')
@ApiBearerAuth('supabase-jwt')
@ApiHeader({ name: 'X-Business-Id', required: true })
@Controller('social')
@UseGuards(BusinessScopeGuard)
@UseInterceptors(PushFlushInterceptor)
@Roles('viewer', 'sales')
export class SocialController {
  constructor(
    private readonly social: SocialService, private readonly meta: MetaConnectService,
    private readonly quick: QuickRepliesService, private readonly rules: InboxRulesService,
  ) {}

  @ApiOperation({ summary: 'WhatsApp Embedded Signup: finish linking a number from the JS SDK result' })
  @Roles('admin') @Post('whatsapp/embedded-signup') embeddedSignup(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: EmbeddedSignupDto) {
    return this.meta.embeddedSignup(b, u.id, dto);
  }

  @ApiOperation({ summary: 'Webhook health: per-Page Meta subscription fields + last event received' })
  @Roles('admin') @Get('webhooks/health') webhookHealth(@CurrentUser() u: AuthUser, @BusinessId() b: string) { return this.social.webhookHealth(u.accessToken, b); }
  @ApiOperation({ summary: 'Re-subscribe every connected Page to the webhook fields Raqimo needs' })
  @Roles('admin') @Post('webhooks/resubscribe') resubscribe(@CurrentUser() u: AuthUser, @BusinessId() b: string) { return this.social.webhookHealth(u.accessToken, b, true); }

  @ApiOperation({ summary: 'Inbox now: open, unassigned, waiting, SLA breached, per agent' })
  @Get('inbox/stats') inboxStats(@CurrentUser() u: AuthUser, @BusinessId() b: string) { return this.rules.stats(u.accessToken, b); }
  @ApiOperation({ summary: 'Assignment + SLA rules (business default and per channel)' })
  @Get('assignment-rules') listRules(@CurrentUser() u: AuthUser, @BusinessId() b: string) { return this.rules.list(u.accessToken, b); }
  @ApiOperation({ summary: 'Create or replace the rule for a channel (channelId null = business default)' })
  @Roles('admin') @Put('assignment-rules') saveRule(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: AssignmentRuleDto) {
    return this.rules.upsert(u.accessToken, b, dto);
  }
  @Roles('admin') @Delete('assignment-rules/:id') removeRule(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.rules.remove(u.accessToken, b, id);
  }

  @ApiOperation({ summary: 'Saved quick replies for the inbox' })
  @Get('quick-replies') quickReplies(@CurrentUser() u: AuthUser, @BusinessId() b: string) { return this.quick.list(u.accessToken, b); }
  @Roles('admin', 'sales') @Post('quick-replies') addQuickReply(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: QuickReplyDto) {
    return this.quick.create(u.accessToken, b, dto);
  }
  @Roles('admin', 'sales') @Patch('quick-replies/:id') editQuickReply(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: QuickReplyDto) {
    return this.quick.update(u.accessToken, b, id, dto);
  }
  @Roles('admin', 'sales') @Delete('quick-replies/:id') removeQuickReply(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.quick.remove(u.accessToken, b, id);
  }

  @ApiOperation({ summary: 'Meta setup status (no secrets), connected channels, webhook + callback URLs' })
  @Get('status') status(@CurrentUser() u: AuthUser, @BusinessId() b: string) { return this.meta.status(u.accessToken, b); }

  @ApiOperation({ summary: 'URL that starts Facebook Login for Business (owner/admin)' })
  @Roles('admin') @Get('connect-url') connectUrl(@CurrentUser() u: AuthUser, @BusinessId() b: string) { return this.meta.connectUrl(b, u.id); }

  @Roles('admin') @Patch('channels/:id') updateChannel(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: ChannelSettingsDto) {
    return this.meta.updateChannel(u.accessToken, b, id, dto);
  }
  @ApiOperation({ summary: 'Import recent Messenger / Instagram chats for a channel (webhooks only carry new ones)' })
  @Post('channels/:id/sync') syncChannel(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.social.syncChannel(u.accessToken, b, id);
  }
  @Roles('admin') @Delete('channels/:id') disconnect(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.meta.disconnectChannel(u.accessToken, b, id);
  }

  @Get('conversations') list(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: ListConversationsDto) {
    return this.social.listConversations(u.accessToken, u.id, b, q);
  }
  @Get('conversations/:id') get(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.social.getConversation(u.accessToken, b, id);
  }
  @Roles('admin', 'sales') @Patch('conversations/:id') update(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: UpdateConversationDto) {
    return this.social.updateConversation(u.accessToken, b, id, dto);
  }
  @Roles('admin', 'sales') @Post('conversations/:id/read') read(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.social.markRead(u.accessToken, b, id);
  }
  @ApiOperation({ summary: 'Reply as a person (24h window; Messenger/Instagram up to 7 days as human agent)' })
  @Roles('admin', 'sales') @Post('conversations/:id/messages') send(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: SendMessageDto) {
    return this.social.send(u.accessToken, u.id, b, id, dto.text.trim());
  }
  @Roles('admin', 'sales') @Get('conversations/:id/templates') templates(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.social.templates(u.accessToken, b, id);
  }
  @Roles('admin', 'sales') @Post('conversations/:id/template') sendTemplate(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: SendTemplateDto) {
    return this.social.sendTemplate(u.accessToken, u.id, b, id, dto);
  }
  @ApiOperation({ summary: 'Ask the AI agent for a suggested reply (not sent)' })
  @Roles('admin', 'sales') @Post('conversations/:id/ai-draft') draft(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.social.draftNow(u.accessToken, b, id);
  }
  @Roles('admin', 'sales') @Post('messages/:id/approve') approve(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: ApproveDraftDto) {
    return this.social.approveDraft(u.accessToken, u.id, b, id, dto.text);
  }
  @ApiOperation({ summary: 'React to a customer message (emoji null = remove). Sent to the customer through Meta.' })
  @Roles('admin', 'sales') @Post('messages/:id/react') react(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: ReactDto) {
    return this.social.react(u.accessToken, b, id, dto.emoji ?? null);
  }
  @ApiOperation({ summary: 'Delete for me: hide a message in Raqimo (Meta cannot unsend from the customer)' })
  @Roles('admin', 'sales') @Delete('messages/:id') hide(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.social.hideMessage(u.accessToken, b, id);
  }
  @ApiOperation({ summary: 'Start a file upload for this chat (signed URL)' })
  @Roles('admin', 'sales') @Post('conversations/:id/attachments/upload-url') attachUrl(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: AttachmentUploadDto) {
    return this.social.attachmentUploadUrl(u.accessToken, b, id, dto.contentType);
  }
  @ApiOperation({ summary: 'Send an uploaded file (image, PDF, video, audio) to the customer' })
  @Roles('admin', 'sales') @Post('conversations/:id/attachments') sendAttachment(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string, @Body() dto: SendAttachmentDto) {
    return this.social.sendAttachment(u.accessToken, u.id, b, id, dto.storagePath, dto.caption, dto.fileName);
  }
  @ApiOperation({ summary: 'Profile photos for these conversations (refreshed from Meta at most daily)' })
  @Post('conversations/avatars') avatars(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Body() dto: AvatarsDto) {
    return this.social.avatars(u.accessToken, b, dto.ids);
  }
  @Roles('admin', 'sales') @Post('messages/:id/discard') discard(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) {
    return this.social.discardDraft(u.accessToken, b, id);
  }

  @Get('posts') posts(@CurrentUser() u: AuthUser, @BusinessId() b: string) { return this.meta.listPosts(u.accessToken, b); }
  @ApiOperation({ summary: 'Create a post: mode draft | schedule | publish (publish = owner/admin only)' })
  @Roles('admin', 'sales') @Post('posts') createPost(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Req() req: { businessRole: BusinessRole }, @Body() dto: CreatePostDto) {
    return this.meta.createPost(u.accessToken, b, dto, { role: req.businessRole, actor: 'user' });
  }
  @Roles('admin', 'sales') @Patch('posts/:id') updatePost(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Req() req: { businessRole: BusinessRole }, @Param('id', ID) id: string, @Body() dto: UpdatePostDto) {
    return this.meta.updatePost(u.accessToken, b, id, dto, { role: req.businessRole });
  }
  @Roles('admin', 'sales') @Delete('posts/:id') removePost(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) { return this.meta.removePost(u.accessToken, b, id); }
  // Publishing and scheduling are owner/admin only (sales may only draft) — same rule as POST /posts mode=publish.
  @Roles('admin') @Post('posts/:id/publish') publish(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Param('id', ID) id: string) { return this.meta.publishNow(u.accessToken, b, id); }

  @ApiOperation({ summary: 'Ad campaign results (Marketing API) + leads/revenue Raqimo attributes to each source' })
  @Roles('owner', 'admin', 'accountant') @Get('ads/insights') ads(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query('days') days?: string) {
    const d = Math.min(90, Math.max(7, Number(days) || 30));
    return this.meta.adsInsights(u.accessToken, b, d);
  }
  @ApiOperation({ summary: 'Lead attribution: leads → deals → won value → invoiced revenue, with spend, CPL and ROAS, by source / campaign / ad' })
  @Roles('owner', 'admin', 'accountant') @Get('ads/attribution') attribution(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query() q: AttributionQueryDto) {
    return this.meta.attribution(u.accessToken, b, q);
  }
  @ApiOperation({ summary: 'Usage & pricing: WhatsApp messages (Meta rate card) and AI tokens, per month, in USD' })
  @Roles('owner', 'admin', 'accountant') @Get('usage') usage(@CurrentUser() u: AuthUser, @BusinessId() b: string, @Query('month') month?: string) {
    return this.meta.usage(u.accessToken, b, month);
  }
}
