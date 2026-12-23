import { Box, Flex, Link } from "@chakra-ui/react";
import { LuExternalLink } from "react-icons/lu";

const Nav = () => {
	return (
		<Box background="black" width="100%" padding={8} color="white">
			<Flex gap="10" justifyContent={"flex-end"} fontSize={"lg"} fontWeight={"bold"}>
				<Link href="/user-guide.html">
					User Guide <LuExternalLink />
				</Link>
				<Link href="https://www.nist.gov/programs-projects/building-system-economics" target="_blank">
					Building System Economics Project <LuExternalLink />
				</Link>
				<Link href="https://github.com/usnistgov/pdf-digitization/" target="_blank">
					Github <LuExternalLink />
				</Link>
			</Flex>
		</Box>
	);
};

export default Nav;
