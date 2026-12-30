import { parser } from "@lezer/javascript";
export const grammar = (dialect: string) => dialect ? parser.configure({ dialect }) : parser;
