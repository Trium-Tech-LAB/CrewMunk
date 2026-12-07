# Crewmunk

<!-- impeccable:product-schema 1 -->

## Platform

web

## Audience and use

The showcase is aimed at the business team that already uses an application and at the developer who evolves it. It opens in English and offers the same content in French. The demo can be read without an account and without access to a repository.

## Product and evidence

Crewmunk links the need expressed by the business side, the shared request and the version the team can try. The local gallery demo uses fictitious data and a trial version prepared by hand. The screenshots keep the language of the interface. Their captions explain the gesture and the result in the reader's language. [Documented journey](../README.md#can-i-keep-both-photos)

The eleven roadmap features are planned after Crewmunk's public launch on GitHub and the release of E11. The first two are per-mission access and the development kit. [Order and scope of the batches](../implementation/PRODUCT_ROADMAP.md#les-onze-priorités)

The `public/` directory contains the two pages, the screenshots and the fonts. From the project root, with Chromium and the development dependencies available, `node --test site/onepage.test.mjs` checks the journey in both languages.
