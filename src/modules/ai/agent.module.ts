import { Module } from '@nestjs/common';
import { AgentClient } from './agent.client';

/** The client for the Raqimo AI agent service, shared by every module that needs the model. */
@Module({ providers: [AgentClient], exports: [AgentClient] })
export class AgentModule {}
