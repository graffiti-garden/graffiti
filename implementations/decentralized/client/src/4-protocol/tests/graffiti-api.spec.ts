import {
  graffitiCRUDTests,
  graffitiDiscoverTests,
  graffitiMediaTests,
} from "@graffiti-garden/api/tests";
import { createGraffiti, useProtocolTestEnvironment } from "./environment.js";

const { sessions } = useProtocolTestEnvironment();
const useSession = () => sessions[0];
const useOtherSession = () => sessions[1];

graffitiCRUDTests(createGraffiti, useSession, useOtherSession);
graffitiMediaTests(createGraffiti, useSession, useOtherSession);
graffitiDiscoverTests(createGraffiti, useSession, useOtherSession);
